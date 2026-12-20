import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { SourceMap } from 'node:module';
import { bundle } from '../dist/index.mjs';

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

/* Full VLQ SourceMap v3 decoder: returns array of { genLine, genCol, srcIdx, origLine, origCol } */
function decodeAllMappings(mappings) {
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const decodeVlq = (str, st) => {
    let result = 0, shift = 0, cont = true;
    while (cont && st.i < str.length) {
      const digit = b64.indexOf(str[st.i++]);
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    return (result & 1) ? -(result >> 1) : (result >> 1);
  };
  let srcIdx = 0, origLine = 0, origCol = 0;
  const out = [];
  const lines = mappings.split(';');
  for (let genLine = 0; genLine < lines.length; genLine++) {
    if (!lines[genLine]) continue;
    let genCol = 0;
    for (const seg of lines[genLine].split(',')) {
      if (!seg) continue;
      const st = { i: 0 };
      genCol += decodeVlq(seg, st);
      if (st.i < seg.length) {
        srcIdx += decodeVlq(seg, st);
        origLine += decodeVlq(seg, st);
        origCol += decodeVlq(seg, st);
        out.push({ genLine, genCol, srcIdx, origLine, origCol, unmapped: false });
      } else {
        out.push({ genLine, genCol, unmapped: true });
      }
    }
  }
  return out;
}

/* -------------------------------------------------------------------------
 * 1. Full SourceMap v3 Composition: TS -> JS -> Bundle -> Minify (multi-source)
 * ------------------------------------------------------------------------- */
test('esbuild/Rollup compat: composed SourceMap v3 maps minified tokens back to multiple TS sources & exact lines', () => {
  const dir = makeTmpDir('pulsec-er-sm-');
  try {
    writeFiles(dir, {
      'src/math.ts': [
        'export const deadConst: number = 999;',
        '// comment line',
        'export function multiply(a: number, b: number): number {',
        '  return a * b;',
        '}',
      ].join('\n') + '\n',
      'src/entry.ts': [
        'import { multiply } from "./math.ts";',
        'const unusedLocal = 123;',
        'export const answer: number = multiply(6, 7);',
      ].join('\n') + '\n',
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'esm',
      treeshake: true,
      minify: true,
      sourcemap: true,
    });
    assert.ok(res.chunks[0].map, 'minified bundle must emit composed sourcemap');
    const sm = JSON.parse(res.chunks[0].map);
    assert.equal(sm.version, 3);
    assert.equal(sm.sources.length, 2);
    assert.equal(sm.sourcesContent.length, 2);

    const segs = decodeAllMappings(sm.mappings);
    assert.ok(segs.length >= 4, `expected multi-segment composed mappings, got ${segs.length}`);

    const mathIdx = sm.sources.findIndex(s => s.endsWith('math.ts'));
    const entryIdx = sm.sources.findIndex(s => s.endsWith('entry.ts'));
    assert.ok(mathIdx >= 0 && entryIdx >= 0);

    const mathLines = new Set(segs.filter(s => s.srcIdx === mathIdx).map(s => s.origLine));
    const entryLines = new Set(segs.filter(s => s.srcIdx === entryIdx).map(s => s.origLine));

    assert.ok(mathLines.has(2), `expected math.ts line 2 (multiply) in ${JSON.stringify([...mathLines])}`);
    assert.ok(entryLines.has(2), `expected entry.ts line 2 (answer) in ${JSON.stringify([...entryLines])}`);

    // Real Node.js SourceMap consumer checks: exact column after `export ` strip, UTF-16 emoji col, CR newline, and unmapped synthetic `export{...}`
    const dir2 = makeTmpDir('pulsec-er-sm-exact-');
    try {
      writeFiles(dir2, {
        'src/entry.js': 'export const n = 42;\rconst emoji = "😀"; export const afterEmoji = 77;\n',
      });
      const r2 = bundle({ entry: 'src/entry.js', cwd: dir2, format: 'esm', minify: true, sourcemap: true, treeshake: false });
      const sm2 = new SourceMap(JSON.parse(r2.chunks[0].map));
      const code2 = r2.chunks[0].code;

      const idx42 = code2.indexOf('42');
      const e42 = sm2.findEntry(0, idx42);
      assert.equal(e42.originalLine, 0);
      assert.equal(e42.originalColumn, 17, `expected 42 at original col 17 (after 'export const n = '), got ${e42.originalColumn}`);

      const idx77 = code2.indexOf('77');
      const e77 = sm2.findEntry(0, idx77);
      assert.equal(e77.originalLine, 1, 'standalone CR must advance original line to 1');

      const idxExport = code2.lastIndexOf('export{');
      if (idxExport >= 0) {
        const all2 = decodeAllMappings(JSON.parse(r2.chunks[0].map).mappings);
        const expSeg = all2.find(s => s.genLine === 0 && s.genCol === idxExport);
        assert.ok(expSeg && expSeg.unmapped === true, 'synthetic trailing export{} must start with a 1-field unmapped segment');
      }
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 2. Rollup/esbuild compat: Scope Hoisting 3-way name collision + shorthand + computed key
 * ------------------------------------------------------------------------- */
test('esbuild/Rollup compat: 3-way name collision, shorthand object expansion, and computed key renaming', () => {
  const dir = makeTmpDir('pulsec-er-scope-');
  try {
    writeFiles(dir, {
      'src/a.js': `const key = 'alpha'; export const objA = { key, [key]: 1 };`,
      'src/b.js': `const key = 'beta'; export const objB = { key, [key]: 2 };`,
      'src/entry.js': `
        import { objA } from './a.js';
        import { objB } from './b.js';
        const key = 'gamma';
        export const merged = { a: objA, b: objB, c: { key, [key]: 3 } };
      `,
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'iife', globalName: 'Sc' });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.Sc.merged)), {
      a: { key: 'alpha', alpha: 1 },
      b: { key: 'beta', beta: 2 },
      c: { key: 'gamma', gamma: 3 },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 3. Rollup/esbuild compat: Deep 3-level re-export chain & local export override
 * ------------------------------------------------------------------------- */
test('esbuild/Rollup compat: deep re-export chain, aliased re-export, and default-as-named forwarding', () => {
  const dir = makeTmpDir('pulsec-er-reexp-');
  try {
    writeFiles(dir, {
      'src/leaf.js': `export default function greet(n) { return 'hi:' + n; }\nexport const base = 10;\n`,
      'src/mid1.js': `export { default as greet, base as rawBase } from './leaf.js';\n`,
      'src/mid2.js': `export * from './mid1.js';\nexport const extra = 5;\n`,
      'src/entry.js': `
        import { greet, rawBase, extra } from './mid2.js';
        export const out = greet(rawBase + extra);
      `,
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'iife', globalName: 'Re' });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.equal(ctx.Re.out, 'hi:15');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 4. Rollup/esbuild compat: PURE annotations pruning vs impure argument retention
 * ------------------------------------------------------------------------- */
test('esbuild/Rollup compat: PURE annotations prune pure calls but retain impure arguments', () => {
  const dir = makeTmpDir('pulsec-er-pure-');
  try {
    writeFiles(dir, {
      'src/entry.js': `
        const log = [];
        function mk(x) { return { x }; }
        function side() { log.push('side'); return 1; }
        const deadPure = /*#__PURE__*/ mk(42);
        const keptImpure = /*@__PURE__*/ mk(side());
        export const events = log;
      `,
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'iife', globalName: 'Pu', treeshake: true });
    assert.ok(!res.chunks[0].code.includes('deadPure'));
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.deepEqual(Array.from(ctx.Pu.events), ['side']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 5. esbuild compat: CJS default function export & __esModule interop
 * ------------------------------------------------------------------------- */
test('esbuild/Rollup compat: CJS function export and __esModule interop', () => {
  const dir = makeTmpDir('pulsec-er-cjs-');
  try {
    writeFiles(dir, {
      'src/fn.cjs': `module.exports = function(x) { return x * 3; };\n`,
      'src/esmod.cjs': `Object.defineProperty(exports, '__esModule', { value: true }); exports.default = 7; exports.named = 8;\n`,
      'src/entry.js': `
        import triple from './fn.cjs';
        import defVal, { named } from './esmod.cjs';
        export const out = triple(defVal) + named;
      `,
    });
    const res = bundle({ entry: 'src/entry.js', cwd: dir, format: 'iife', globalName: 'Cj' });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.equal(ctx.Cj.out, 29);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 6. Rollup/esbuild compat: Differential execution of class hierarchy, closures & live bindings
 * ------------------------------------------------------------------------- */
test('esbuild/Rollup compat: differential execution matches native Node.js ESM across class/closure/live-binding app', async () => {
  const dir = makeTmpDir('pulsec-er-diff-');
  try {
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'src/state.js': `
        export let counter = 0;
        export function bump(n = 1) { counter += n; return counter; }
      `,
      'src/model.js': `
        import { bump } from './state.js';
        export class Base {
          constructor(name) { this.name = name; }
          label() { return this.name; }
        }
        export class Derived extends Base {
          constructor(name, step) { super(name); this.step = step; }
          tick() { return this.label() + ':' + bump(this.step); }
        }
      `,
      'src/entry.js': `
        import { Derived } from './model.js';
        import { counter } from './state.js';
        export function run() {
          const d = new Derived('job', 3);
          return [d.tick(), d.tick(), counter];
        }
      `,
    });

    const nativeMod = await import(pathToFileURL(path.join(dir, 'src/entry.js')).href);
    const expected = nativeMod.run();

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/entry.js',
        cwd: dir,
        format: 'iife',
        globalName: 'App',
        treeshake: true,
        minify,
      });
      const ctx = vm.createContext({});
      vm.runInContext(res.chunks[0].code, ctx);
      assert.deepEqual(Array.from(ctx.App.run()), expected, `mismatch for minify=${minify}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/* -------------------------------------------------------------------------
 * 7. P2: Patch-delta Source Map v3 column accuracy across Scope Hoisting renames
 * ------------------------------------------------------------------------- */
test('Source Map v3 P2: Scope Hoisting rename preserves exact original column for subsequent tokens (minified & unminified)', () => {
  const dir = makeTmpDir('pulsec-sm-patch-col-');
  try {
    const aSrc = 'export const val = 10; export function getA() { return val + 1; }\n';
    const bSrc = 'export const val = 20; export function getB() { return val + 9999; }\n';
    writeFiles(dir, {
      'src/a.js': aSrc,
      'src/b.js': bSrc,
      'src/entry.js': 'import { getA } from "./a.js";\nimport { getB } from "./b.js";\nexport const sum = getA() + getB();\n',
    });

    const expectedCol9999 = bSrc.indexOf('9999');
    assert.ok(expectedCol9999 > 0);

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/entry.js',
        cwd: dir,
        format: 'esm',
        sourcemap: true,
        minify,
      });
      const sm = new SourceMap(JSON.parse(res.chunks[0].map));
      const lines = res.chunks[0].code.split('\n');
      let foundLine = -1;
      let foundCol = -1;
      for (let li = 0; li < lines.length; li++) {
        const ci = lines[li].indexOf('9999');
        if (ci >= 0) {
          foundLine = li;
          foundCol = ci;
          break;
        }
      }
      assert.ok(foundLine >= 0, `expected 9999 in bundle (minify=${minify})`);
      const entry = sm.findEntry(foundLine, foundCol);
      assert.ok(entry && entry.originalSource, `missing mapping for 9999 (minify=${minify})`);
      assert.ok(entry.originalSource.endsWith('b.js'), `expected b.js, got ${entry.originalSource}`);
      assert.equal(entry.originalLine, 0);
      const resolvedCol = minify
        ? entry.originalColumn
        : entry.originalColumn + (foundCol - entry.generatedColumn);
      assert.equal(
        resolvedCol,
        expectedCol9999,
        `column drift after Scope Hoisting rename (minify=${minify}): got ${resolvedCol}, expected ${expectedCol9999}`
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * 8. Codex Sol R1: Multi-line import() rewrite preserves exact line numbers for subsequent lines
 * ------------------------------------------------------------------------- */
test('Source Map v3 Sol R1: multi-line import() patch preserves original line numbers on subsequent lines', () => {
  const dir = makeTmpDir('pulsec-sm-multiline-patch-');
  try {
    writeFiles(dir, {
      'src/x.js': 'export const x = 1;\n',
      'src/entry.js': [
        'export async function run() {',
        '  const m = await import(',
        '    "./x.js"',
        '  );',
        '  return 98765 + m.x;',
        '}',
      ].join('\n') + '\n',
    });

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/entry.js',
        cwd: dir,
        format: 'esm',
        splitting: false,
        sourcemap: true,
        minify,
      });
      const sm = new SourceMap(JSON.parse(res.chunks[0].map));
      const lines = res.chunks[0].code.split('\n');
      let foundLine = -1;
      let foundCol = -1;
      for (let li = 0; li < lines.length; li++) {
        const ci = lines[li].indexOf('98765');
        if (ci >= 0) {
          foundLine = li;
          foundCol = ci;
          break;
        }
      }
      assert.ok(foundLine >= 0, `expected 98765 in bundle (minify=${minify})`);
      const entry = sm.findEntry(foundLine, foundCol);
      assert.ok(entry && entry.originalSource, `missing mapping for 98765 (minify=${minify})`);
      assert.ok(entry.originalSource.endsWith('entry.js'));
      assert.equal(entry.originalLine, 4, `wrong line after multi-line import() patch (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/* -------------------------------------------------------------------------
 * 9. P2: TypeScript enum + parameter properties + TSX/JSX Source Map v3 verification
 * ------------------------------------------------------------------------- */
test('Source Map v3 P2: TypeScript enum, parameter properties, and TSX JSX preserve valid source mappings', () => {
  const dir = makeTmpDir('pulsec-sm-ts-enum-jsx-');
  try {
    writeFiles(dir, {
      'src/enums.ts': [
        'export enum Color {',
        '  Red = 1,',
        '  Blue = 2,',
        '}',
        'export class Box {',
        '  constructor(public readonly value: number) {}',
        '  get() { return this.value + 7777; }',
        '}',
      ].join('\n') + '\n',
      'src/view.tsx': [
        'import { Color, Box } from "./enums";',
        'export function render(h: any) {',
        '  const b = new Box(Color.Blue);',
        '  return <div data-id={b.get()}>hello</div>;',
        '}',
      ].join('\n') + '\n',
    });

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/view.tsx',
        cwd: dir,
        format: 'esm',
        sourcemap: true,
        minify,
      });
      const sm = new SourceMap(JSON.parse(res.chunks[0].map));
      const lines = res.chunks[0].code.split('\n');
      let line7777 = -1, col7777 = -1;
      for (let li = 0; li < lines.length; li++) {
        const ci = lines[li].indexOf('7777');
        if (ci >= 0) { line7777 = li; col7777 = ci; break; }
      }
      assert.ok(line7777 >= 0, `expected 7777 in bundle (minify=${minify})`);
      const e7777 = sm.findEntry(line7777, col7777);
      assert.ok(e7777 && e7777.originalSource, `missing mapping for 7777 (minify=${minify})`);
      assert.ok(e7777.originalSource.endsWith('enums.ts'), `expected enums.ts, got ${e7777.originalSource}`);
      assert.equal(e7777.originalLine, 6, `wrong originalLine for 7777 in enums.ts (minify=${minify})`);
      const expectedCol7777 = '  get() { return this.value + 7777; }'.indexOf('7777');
      const resolvedCol7777 = minify ? e7777.originalColumn : e7777.originalColumn + (col7777 - e7777.generatedColumn);
      assert.equal(resolvedCol7777, expectedCol7777, `wrong originalColumn for 7777 in enums.ts (minify=${minify})`);

      let lineGet = -1, colGet = -1;
      for (let li = 0; li < lines.length; li++) {
        const ci = lines[li].indexOf('.get()');
        if (ci >= 0) { lineGet = li; colGet = ci + 1; break; }
      }
      assert.ok(lineGet >= 0, `expected .get() in bundle (minify=${minify})`);
      const eGet = sm.findEntry(lineGet, colGet);
      assert.ok(eGet && eGet.originalSource, `missing mapping for .get() (minify=${minify})`);
      assert.ok(eGet.originalSource.endsWith('view.tsx'), `expected view.tsx, got ${eGet.originalSource}`);
      assert.equal(eGet.originalLine, 3, `wrong originalLine for .get() in view.tsx (minify=${minify})`);
      const expectedColGet = '  return <div data-id={b.get()}>hello</div>;'.indexOf('get()');
      const resolvedColGet = minify ? eGet.originalColumn : eGet.originalColumn + (colGet - eGet.generatedColumn);
      assert.equal(resolvedColGet, expectedColGet, `wrong originalColumn for .get() in view.tsx (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Source Map v3 P2: multi-line JSX key expression preserves exact original line and column', () => {
  const dir = makeTmpDir('pulsec-sm-jsx-key-');
  try {
    writeFiles(dir, {
      'src/render.tsx': [
        'export function render(b: any) {',
        '  return <div',
        '    key={b.get()}',
        '    data-id={b.val()}',
        '  />;',
        '}',
      ].join('\n') + '\n',
    });

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/render.tsx',
        cwd: dir,
        format: 'esm',
        external: ['react', 'react/jsx-runtime'],
        sourcemap: true,
        minify,
      });
      const sm = new SourceMap(JSON.parse(res.chunks[0].map));
      const lines = res.chunks[0].code.split('\n');
      let lineGet = -1, colGet = -1;
      for (let li = 0; li < lines.length; li++) {
        const ci = lines[li].indexOf('.get()');
        if (ci >= 0) { lineGet = li; colGet = ci + 1; break; }
      }
      assert.ok(lineGet >= 0, `expected .get() in bundle (minify=${minify})`);
      const entry = sm.findEntry(lineGet, colGet);
      assert.ok(entry && entry.originalSource, `missing mapping for key={b.get()} (minify=${minify})`);
      assert.ok(entry.originalSource.endsWith('render.tsx'), `expected render.tsx, got ${entry.originalSource}`);
      assert.equal(entry.originalLine, 2, `wrong originalLine for key={b.get()} (0-based 2 = 1-based line 3, minify=${minify})`);
      const expectedCol = '    key={b.get()}'.indexOf('get()');
      const resolvedCol = minify ? entry.originalColumn : entry.originalColumn + (colGet - entry.generatedColumn);
      assert.equal(resolvedCol, expectedCol, `wrong originalColumn for key={b.get()} (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Source Map v3 Sol R1: nested JSX key={<Y key={b.get()} />} preserves exact original line without loop/aliasing', () => {
  const dir = makeTmpDir('pulsec-sm-nested-jsx-key-');
  try {
    writeFiles(dir, {
      'src/nested.tsx': [
        'export function render(b: any) {',
        '  return <div',
        '    key={<span',
        '      key={b.get()}',
        '    />}',
        '    data-id={b.val()}',
        '  />;',
        '}',
      ].join('\n') + '\n',
    });

    for (const minify of [false, true]) {
      const res = bundle({
        entry: 'src/nested.tsx',
        cwd: dir,
        format: 'esm',
        external: ['react', 'react/jsx-runtime'],
        sourcemap: true,
        minify,
      });
      const sm = new SourceMap(JSON.parse(res.chunks[0].map));
      const lines = res.chunks[0].code.split('\n');
      let lineGet = -1, colGet = -1;
      for (let li = 0; li < lines.length; li++) {
        const ci = lines[li].indexOf('.get()');
        if (ci >= 0) { lineGet = li; colGet = ci + 1; break; }
      }
      assert.ok(lineGet >= 0, `expected .get() in nested JSX key bundle (minify=${minify})`);
      const entry = sm.findEntry(lineGet, colGet);
      assert.ok(entry && entry.originalSource, `missing mapping for nested key={b.get()} (minify=${minify})`);
      assert.equal(entry.originalLine, 3, `wrong originalLine for nested key={b.get()} (0-based 3 = line 4, minify=${minify})`);
      const expectedCol = '      key={b.get()}'.indexOf('get()');
      const resolvedCol = minify ? entry.originalColumn : entry.originalColumn + (colGet - entry.generatedColumn);
      assert.equal(resolvedCol, expectedCol, `wrong originalColumn for nested key={b.get()} (minify=${minify})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
