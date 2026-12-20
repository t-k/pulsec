import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');

const importFile = (p) => import(pathToFileURL(p).href);

const SIX_CONFIGS = [
  { format: 'esm', splitting: false, minify: false },
  { format: 'esm', splitting: false, minify: true },
  { format: 'esm', splitting: true, minify: false },
  { format: 'esm', splitting: true, minify: true },
  { format: 'cjs', splitting: false, minify: false },
  { format: 'cjs', splitting: false, minify: true },
];

const EIGHT_CONFIGS = [
  ...SIX_CONFIGS,
  { format: 'iife', splitting: false, minify: false },
  { format: 'iife', splitting: false, minify: true },
];

async function runBundled(files, cfg, extraOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-pm-'));
  try {
    for (const [rel, src] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, src);
    }
    const outDir = path.join(dir, 'dist');
    fs.mkdirSync(outDir, { recursive: true });
    if (cfg.format === 'esm') {
      fs.writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}\n');
    }
    const entryRel = extraOpts.entryRel || 'entry.mjs';
    const rawOpts = { ...extraOpts };
    delete rawOpts.entryRel;
    delete rawOpts.afterLoad;
    const res = bundle({
      entry: path.join(dir, entryRel),
      cwd: dir,
      outDir,
      format: cfg.format,
      splitting: cfg.splitting,
      minify: cfg.minify,
      treeshake: cfg.treeshake ?? true,
      ...(cfg.format === 'iife' ? { globalName: 'Lib' } : {}),
      ...rawOpts,
    });
    for (const ch of res.chunks) {
      const fname = cfg.format === 'cjs' ? ch.fileName.replace(/\.js$/, '.cjs') : ch.fileName;
      fs.writeFileSync(path.join(outDir, fname), ch.code);
      if (ch.map) {
        fs.writeFileSync(path.join(outDir, `${fname}.map`), ch.map);
      }
    }
    const entryChunk = res.chunks.find((c) => c.isEntry) || res.chunks[0];
    const entryFname = cfg.format === 'cjs' ? entryChunk.fileName.replace(/\.js$/, '.cjs') : entryChunk.fileName;
    const entryOut = path.join(outDir, entryFname);
    if (cfg.format === 'esm') {
      const mod = await importFile(entryOut);
      const value = extraOpts.afterLoad
        ? await extraOpts.afterLoad(mod)
        : typeof mod.run === 'function' ? await mod.run() : undefined;
      return { mod, value, chunks: res.chunks };
    }
    if (cfg.format === 'cjs') {
      const req = createRequire(entryOut);
      const mod = req(entryOut);
      return { mod, value: typeof mod.run === 'function' ? await mod.run() : undefined, chunks: res.chunks };
    }
    const lib = new Function(`${entryChunk.code}\nreturn typeof Lib !== 'undefined' ? Lib : undefined;`)();
    return { mod: lib, value: lib && typeof lib.run === 'function' ? await lib.run() : undefined, chunks: res.chunks };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Finding #5: ternary `?` immediately followed by `.5` preserves subsequent division and import references across all 8 configs', async () => {
  const files = {
    'dep.mjs': 'export const n = 3;\n',
    'entry.mjs': `
      import { n as divisor } from './dep.mjs';
      export function run() {
        const a = false?.5:{ valueOf() { return 12 } } / divisor / 2;
        const b = false?.0:{ valueOf() { return 12 } } / divisor / 2;
        const c = false?.9:{ valueOf() { return 12 } } / divisor / 2;
        const d = ({ k: 6 })?.// line comment right after ?. (ASCII 47 < '0')
          k / divisor;
        const e = ({ $k: 6 })?.$k / divisor;
        return [a, b, c, d, e];
      }
    `,
  };
  for (const cfg of EIGHT_CONFIGS) {
    const { value } = await runBundled(files, cfg);
    assert.deepEqual(value, [2, 2, 2, 2, 2], JSON.stringify(cfg));
  }
});

test('Finding #1: destructuring default arrow with regex after if/while/empty-block rejects writing to imported binding across all 8 configs', async () => {
  const variants = [
    '[count, tail = () => { if (true) /}/.test("x"); }] = [99];',
    '[count, tail = () => { while (false) /}/.test("x"); }] = [99];',
    '[count, tail = () => { {} /}/.test("x"); }] = [99];',
    '({ count, tail = () => { for (;false;) /}/.test("x"); } } = { count: 99 });',
  ];
  for (const stmt of variants) {
    const files = {
      'bridge.mjs': 'export let count = 7;\n',
      'entry.mjs': `
        import { count } from './bridge.mjs';
        export function run() {
          let tail;
          let error = null;
          try {
            ${stmt}
          } catch (e) {
            error = e.name;
          }
          return [error, count];
        }
      `,
    };
    for (const cfg of EIGHT_CONFIGS) {
      const { value } = await runBundled(files, cfg);
      assert.deepEqual(value, ['TypeError', 7], `${stmt} :: ${JSON.stringify(cfg)}`);
    }
  }
});

test('Finding #2: external ESM mutable named and default exports stay live in CJS output (and all 6 configs)', async () => {
  const files = {
    'node_modules/pkg-a/package.json': '{"name":"pkg-a","type":"module","exports":"./index.mjs"}\n',
    'node_modules/pkg-a/index.mjs': 'export let v = 1;\nexport function bump() { v = 3; }\nexport { v as default };\n',
    'entry.mjs': `
      import d, { v, bump } from 'pkg-a';
      import * as ns from 'pkg-a';
      export function run() {
        const before = [v, d, ns.v, ns.default];
        bump();
        return [before, [v, d, ns.v, ns.default]];
      }
    `,
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(files, cfg, { external: ['pkg-a'] });
    assert.deepEqual(value, [[1, 1, 1, 1], [3, 3, 3, 3]], JSON.stringify(cfg));
  }
});

test('Finding #3: re-exporting externally imported names via `export { v, bump }` preserves live public exports across all 6 configs', async () => {
  const files = {
    'node_modules/pkg-a/package.json': '{"name":"pkg-a","type":"module","exports":"./index.mjs"}\n',
    'node_modules/pkg-a/index.mjs': 'export let v = 1;\nexport function bump() { v = 3; }\nexport { v as default };\n',
    'entry.mjs': `
      import d, { v, bump } from 'pkg-a';
      import * as ns from 'pkg-a';
      export { v, bump, d as defVal, ns };
    `,
  };
  for (const cfg of SIX_CONFIGS) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-f3-'));
    try {
      for (const [rel, src] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, src);
      }
      const outDir = path.join(dir, 'dist');
      fs.mkdirSync(outDir, { recursive: true });
      if (cfg.format === 'esm') fs.writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}\n');
      const res = bundle({
        entry: path.join(dir, 'entry.mjs'),
        cwd: dir,
        outDir,
        format: cfg.format,
        splitting: cfg.splitting,
        minify: cfg.minify,
        external: ['pkg-a'],
      });
      for (const ch of res.chunks) {
        const fname = cfg.format === 'cjs' ? ch.fileName.replace(/\.js$/, '.cjs') : ch.fileName;
        fs.writeFileSync(path.join(outDir, fname), ch.code);
      }
      const entryChunk = res.chunks.find((c) => c.isEntry) || res.chunks[0];
      const entryOut = path.join(outDir, cfg.format === 'cjs' ? entryChunk.fileName.replace(/\.js$/, '.cjs') : entryChunk.fileName);
      const mod = cfg.format === 'esm' ? await importFile(entryOut) : createRequire(entryOut)(entryOut);
      const before = [mod.v, mod.defVal, mod.ns.v];
      mod.bump();
      const after = [mod.v, mod.defVal, mod.ns.v];
      assert.deepEqual([before, after], [[1, 1, 1], [3, 3, 3]], JSON.stringify(cfg));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Also test internal relay `import { v, bump } from 'pkg-a'; export { v as rv, bump };`
  const relayFiles = {
    'node_modules/pkg-a/package.json': '{"name":"pkg-a","type":"module","exports":"./index.mjs"}\n',
    'node_modules/pkg-a/index.mjs': 'export let v = 10;\nexport function bump() { v = 25; }\n',
    'relay.mjs': 'import { v, bump } from "pkg-a";\nexport { v as rv, bump };\n',
    'entry.mjs': 'import { rv, bump } from "./relay.mjs";\nexport function run() { const b = rv; bump(); return [b, rv]; }\n',
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(relayFiles, cfg, { external: ['pkg-a'] });
    assert.deepEqual(value, [10, 25], `relay :: ${JSON.stringify(cfg)}`);
  }
});

test('Finding #4: circular dependency involving CJS matches Node across all 4 import/re-export orderings and all 8 configs', async () => {
  const cases = [
    {
      name: '4A: CJS import before cyclic ESM import -> 1',
      files: {
        'x.cjs': 'exports.n = 1;\n',
        'b.mjs': 'import { get } from "./a.mjs";\nglobalThis.__obs4 = get();\n',
        'a.mjs': 'import { n } from "./x.cjs";\nimport "./b.mjs";\nexport function get() { return n; }\nexport const run = () => [globalThis.__obs4, get()];\n',
      },
      expected: [1, 1],
    },
    {
      name: '4B: CJS import after cyclic ESM import -> undefined during cycle, 1 after',
      files: {
        'x.cjs': 'exports.n = 1;\n',
        'b.mjs': 'import { get } from "./a.mjs";\nglobalThis.__obs4 = get();\n',
        'a.mjs': 'import "./b.mjs";\nimport { n } from "./x.cjs";\nexport function get() { return n; }\nexport const run = () => [globalThis.__obs4, get()];\n',
      },
      expected: [undefined, 1],
    },
    {
      name: '4C: CJS explicit re-export before cyclic ESM import -> 1',
      files: {
        'x.cjs': 'exports.n = 1;\n',
        'b.mjs': 'import { n } from "./a.mjs";\nglobalThis.__obs4 = n;\n',
        'a.mjs': 'export { n } from "./x.cjs";\nimport "./b.mjs";\nexport const run = () => globalThis.__obs4;\n',
      },
      expected: 1,
    },
    {
      name: '4D: CJS explicit re-export after cyclic ESM import -> undefined during cycle, 1 on export',
      files: {
        'x.cjs': 'exports.n = 1;\n',
        'b.mjs': 'import { n } from "./a.mjs";\nglobalThis.__obs4 = n;\nexport const readLater = () => n;\n',
        'a.mjs': 'import { readLater } from "./b.mjs";\nexport { n } from "./x.cjs";\nexport const run = () => [globalThis.__obs4, readLater()];\n',
      },
      expected: [undefined, 1],
    },
  ];

  for (const tc of cases) {
    for (const cfg of EIGHT_CONFIGS) {
      delete globalThis.__obs4;
      const { value } = await runBundled(tc.files, cfg, { entryRel: 'a.mjs' });
      assert.deepEqual(value, tc.expected, `${tc.name} :: ${JSON.stringify(cfg)}`);
    }
  }
  delete globalThis.__obs4;
});

test('External export * conditions 5a-5f match Node across all 6 configs', async () => {
  // 5a: Two external packages with browser/node conditional exports converging per-environment to the same declaration
  const files5a = {
    'node_modules/shared/package.json': '{"name":"shared","type":"module","exports":{"browser":"./browser.mjs","node":"./node.mjs"}}\n',
    'node_modules/shared/browser.mjs': 'export const v = "browser-v";\n',
    'node_modules/shared/node.mjs': 'export const v = "node-v";\n',
    'node_modules/pkg-1/package.json': '{"name":"pkg-1","type":"module","exports":{"browser":"./b.mjs","node":"./n.mjs"}}\n',
    'node_modules/pkg-1/b.mjs': 'export { v } from "shared";\n',
    'node_modules/pkg-1/n.mjs': 'export { v } from "shared";\n',
    'node_modules/pkg-2/package.json': '{"name":"pkg-2","type":"module","exports":{"browser":"./b.mjs","node":"./n.mjs"}}\n',
    'node_modules/pkg-2/b.mjs': 'export * from "shared";\n',
    'node_modules/pkg-2/n.mjs': 'export * from "shared";\n',
    'barrel.mjs': 'export * from "pkg-1";\nexport * from "pkg-2";\n',
    'entry.mjs': 'import { v } from "./barrel.mjs";\nimport * as ns from "./barrel.mjs";\nexport const run = () => [v, ns.v, "v" in ns];\n',
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(files5a, cfg, { external: ['pkg-1', 'pkg-2', 'shared'] });
    assert.deepEqual(value, ['node-v', 'node-v', true], `5a :: ${JSON.stringify(cfg)}`);
  }

  // 5b: Same base.v re-exported via 2 external paths + export * from 'node:path'
  const files5b = {
    'node_modules/base/package.json': '{"name":"base","type":"module","exports":"./index.mjs"}\n',
    'node_modules/base/index.mjs': 'export const v = 42;\n',
    'node_modules/left/package.json': '{"name":"left","type":"module","exports":"./index.mjs"}\n',
    'node_modules/left/index.mjs': 'export * from "base";\n',
    'node_modules/right/package.json': '{"name":"right","type":"module","exports":"./index.mjs"}\n',
    'node_modules/right/index.mjs': 'export { v } from "base";\n',
    'barrel.mjs': 'export * from "left";\nexport * from "right";\nexport * from "node:path";\n',
    'entry.mjs': 'import { v, sep } from "./barrel.mjs";\nexport const run = () => [v, typeof sep];\n',
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(files5b, cfg, { external: ['left', 'right', 'base', 'node:path'] });
    assert.deepEqual(value, [42, 'string'], `5b :: ${JSON.stringify(cfg)}`);
  }

  // 5c: Two external packages both re-exporting node:path's `sep` as `v`
  const files5c = {
    'node_modules/p1/package.json': '{"name":"p1","type":"module","exports":"./index.mjs"}\n',
    'node_modules/p1/index.mjs': 'export { sep as v } from "node:path";\n',
    'node_modules/p2/package.json': '{"name":"p2","type":"module","exports":"./index.mjs"}\n',
    'node_modules/p2/index.mjs': 'import { sep } from "path";\nexport { sep as v };\n',
    'barrel.mjs': 'export * from "p1";\nexport * from "p2";\n',
    'entry.mjs': 'import { v } from "./barrel.mjs";\nimport * as ns from "./barrel.mjs";\nexport const run = () => [v === pathSep, ns.v === pathSep];\nconst pathSep = v;\n',
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(files5c, cfg, { external: ['p1', 'p2', 'node:path', 'path'] });
    assert.deepEqual(value, [true, true], `5c :: ${JSON.stringify(cfg)}`);
  }

  // 5d: Unique mutable `v` and `bump` via star alongside another external dep and `node:path`
  const files5d = {
    'node_modules/pkg-mut/package.json': '{"name":"pkg-mut","type":"module","exports":"./index.mjs"}\n',
    'node_modules/pkg-mut/index.mjs': 'export let v = 1;\nexport function bump() { v = 3; }\n',
    'node_modules/pkg-other/package.json': '{"name":"pkg-other","type":"module","exports":"./index.mjs"}\n',
    'node_modules/pkg-other/index.mjs': 'export const other = 9;\n',
    'b1.mjs': 'export * from "pkg-mut";\n',
    'b2.mjs': 'export * from "pkg-other";\nexport * from "node:path";\n',
    'barrel.mjs': 'export * from "./b1.mjs";\nexport * from "./b2.mjs";\n',
    'entry.mjs': 'import { v, bump } from "./barrel.mjs";\nexport function run() { const before = v; bump(); return [before, v]; }\n',
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(files5d, cfg, { external: ['pkg-mut', 'pkg-other', 'node:path'] });
    assert.deepEqual(value, [1, 3], `5d :: ${JSON.stringify(cfg)}`);
  }

  // 5e: External package without `exports`, where `module` and `main` point to different files
  const files5e = {
    'node_modules/pkg-legacy/package.json': '{"name":"pkg-legacy","main":"./main.mjs","module":"./module.mjs"}\n',
    'node_modules/pkg-legacy/main.mjs': 'export const fromMain = 10;\n',
    'node_modules/pkg-legacy/module.mjs': 'export const v = 999;\nexport const fromMain = 10;\n',
    'node_modules/pkg-real/package.json': '{"name":"pkg-real","type":"module","exports":"./index.mjs"}\n',
    'node_modules/pkg-real/index.mjs': 'export const v = 77;\n',
    'barrel.mjs': 'export * from "pkg-legacy";\nexport * from "pkg-real";\n',
    'entry.mjs': 'import { v } from "./barrel.mjs";\nexport const run = () => v;\n',
  };
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled(files5e, cfg, { external: ['pkg-legacy', 'pkg-real'] });
    assert.equal(value, 77, `5e :: ${JSON.stringify(cfg)}`);
  }

  // 5f: External CJS exporting primitive null / 7 / 'hello' alongside another external ESM providing target name
  for (const primLiteral of ['null', '7', '"hello"']) {
    const files5f = {
      'node_modules/pkg-prim/package.json': '{"name":"pkg-prim","main":"./index.cjs"}\n',
      'node_modules/pkg-prim/index.cjs': `module.exports = ${primLiteral};\n`,
      'node_modules/pkg-esm/package.json': '{"name":"pkg-esm","type":"module","exports":"./index.mjs"}\n',
      'node_modules/pkg-esm/index.mjs': 'export const targetVal = 55;\n',
      'barrel.mjs': 'export * from "pkg-prim";\nexport * from "pkg-esm";\n',
      'entry.mjs': 'import { targetVal } from "./barrel.mjs";\nimport * as ns from "./barrel.mjs";\nexport const run = () => [targetVal, ns.targetVal];\n',
    };
    for (const cfg of SIX_CONFIGS) {
      const { value } = await runBundled(files5f, cfg, { external: ['pkg-prim', 'pkg-esm'] });
      assert.deepEqual(value, [55, 55], `5f(${primLiteral}) :: ${JSON.stringify(cfg)}`);
    }
  }
});

test('Track A-3 (#1-#5): CJS default star rejection, single module.exports getter read, host gopd restore, Object.prototype.value pollution, and keyword property this', async () => {
  // A3-1: Default import through `export * from "./data.cjs"` fails at bundle link time
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-a3-1-'));
  try {
    fs.writeFileSync(path.join(dir1, 'data.cjs'), 'exports.default = 42;\n');
    fs.writeFileSync(path.join(dir1, 'relay.mjs'), 'export * from "./data.cjs";\n');
    fs.writeFileSync(path.join(dir1, 'entry.mjs'), 'import d from "./relay.mjs";\nexport const run = () => d;\n');
    for (const cfg of SIX_CONFIGS) {
      assert.throws(
        () => bundle({ entry: path.join(dir1, 'entry.mjs'), cwd: dir1, format: cfg.format, splitting: cfg.splitting, minify: cfg.minify }),
        /default/i,
        `A3-1 :: ${JSON.stringify(cfg)}`
      );
    }
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // A3-2: `module.exports` getter evaluated once when combining `import { x }` and `import * as ns`
  const files2 = {
    'dep.cjs': 'exports.x = 1;\nObject.defineProperty(module, "exports", { get() { globalThis.__a32Reads++; return exports; } });\n',
    'entry.mjs': 'import { x } from "./dep.cjs";\nimport * as ns from "./dep.cjs";\nexport const run = () => [x, ns.x, ns.default.x, globalThis.__a32Reads];\n',
  };
  for (const cfg of SIX_CONFIGS) {
    globalThis.__a32Reads = 0;
    const { value } = await runBundled(files2, cfg);
    assert.deepEqual(value, [1, 1, 1, 1], `A3-2 :: ${JSON.stringify(cfg)}`);
  }
  delete globalThis.__a32Reads;

  // A3-3: Host replaces Object.getOwnPropertyDescriptor before load and restore.mjs restores it
  const savedGopdDesc = Object.getOwnPropertyDescriptor(Object, 'getOwnPropertyDescriptor');
  const realGopd = Object.getOwnPropertyDescriptor;
  const files3 = {
    'dep.cjs': 'exports.x = 1;\n',
    'restore.mjs': 'Object.getOwnPropertyDescriptor = globalThis.__realGopd;\n',
    'entry.mjs': 'import "./dep.cjs";\nimport "./restore.mjs";\nimport { x } from "./dep.cjs";\nexport const run = () => x;\n',
  };
  try {
    for (const cfg of SIX_CONFIGS) {
      globalThis.__realGopd = realGopd;
      Object.getOwnPropertyDescriptor = (obj, key) => (key === 'x' ? { value: 99, enumerable: true } : realGopd(obj, key));
      try {
        const { value } = await runBundled(files3, cfg);
        assert.equal(value, 1, `A3-3 :: ${JSON.stringify(cfg)}`);
      } finally {
        Object.defineProperty(Object, 'getOwnPropertyDescriptor', savedGopdDesc);
      }
    }
  } finally {
    Object.defineProperty(Object, 'getOwnPropertyDescriptor', savedGopdDesc);
    delete globalThis.__realGopd;
  }

  // A3-4: Object.prototype.value pollution active while __toESM defines accessor descriptors
  const files4 = {
    'dep.cjs': 'exports.x = 1;\nObject.defineProperty(exports, "y", { enumerable: true, get() { return 7; } });\nObject.prototype.value = 91;\n',
    'entry.mjs': 'import * as ns from "./dep.cjs";\nexport function run() { const r = [ns.x, ns.y]; delete Object.prototype.value; return r; }\n',
  };
  try {
    for (const cfg of SIX_CONFIGS) {
      delete Object.prototype.value;
      const { value } = await runBundled(files4, cfg);
      assert.deepEqual(value, [1, 7], `A3-4 :: ${JSON.stringify(cfg)}`);
    }
  } finally {
    delete Object.prototype.value;
  }

  // A3-5: Object literal with keyword property `function: { x: this.x }` preserves namespace receiver `this`
  const files5 = {
    'dep.mjs': 'export const x = 4;\nexport function f() { return { function: { x: this.x } }.function.x; }\n',
    'entry.mjs': 'import * as ns from "./dep.mjs";\nexport const run = () => ns.f();\n',
  };
  for (const cfg of EIGHT_CONFIGS) {
    const { value } = await runBundled(files5, cfg);
    assert.equal(value, 4, `A3-5 :: ${JSON.stringify(cfg)}`);
  }
});

test('Track B: splitting: true dynamic import() of CJS-star barrel defers namespace construction and CJS ownKeys until import() runs', async () => {
  const files = {
    'dep.cjs': `
      const raw = { a: 10, b: 20 };
      exports.a = 10;
      exports.b = 20;
      module.exports = new Proxy(raw, {
        ownKeys(t) {
          globalThis.__trackBOwnKeys = (globalThis.__trackBOwnKeys || 0) + 1;
          return Reflect.ownKeys(t);
        },
        getOwnPropertyDescriptor(t, k) {
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
      });
    `,
    'target.mjs': `
      export const staticVal = 99;
      export * from './dep.cjs';
    `,
    'entry.mjs': `
      import { staticVal } from './target.mjs';
      export const loadTarget = () => import(
        /* keep multiline for B9 sourcemap */
        './target.mjs'
      );
      export { staticVal };
    `,
  };

  for (const minify of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-track-b-'));
    try {
      for (const [rel, src] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, rel), src);
      }
      const outDir = path.join(dir, 'dist');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}\n');
      const res = bundle({
        entry: path.join(dir, 'entry.mjs'),
        cwd: dir,
        outDir,
        format: 'esm',
        splitting: true,
        minify,
        sourcemap: true,
      });
      for (const ch of res.chunks) {
        fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
        assert.ok(ch.map && ch.map.length > 0, `sourcemap emitted for ${ch.fileName} (minify=${minify})`);
      }
      globalThis.__trackBOwnKeys = 0;
      const entryMod = await importFile(path.join(outDir, 'entry.js'));
      assert.equal(entryMod.staticVal, 99);
      assert.equal(globalThis.__trackBOwnKeys, 0, `ownKeys must be 0 before import() runs (minify=${minify})`);

      const ns1 = await entryMod.loadTarget();
      assert.ok(globalThis.__trackBOwnKeys >= 1, `ownKeys runs when import() executes (minify=${minify})`);
      const keysAfterFirst = globalThis.__trackBOwnKeys;
      assert.equal(ns1.a, 10);
      assert.equal(ns1.b, 20);
      assert.equal(ns1.staticVal, 99);

      const ns2 = await entryMod.loadTarget();
      assert.equal(ns1, ns2, `singleton MNO cached across repeated import() (minify=${minify})`);
      assert.equal(globalThis.__trackBOwnKeys, keysAfterFirst, `cached MNO does not re-run ownKeys (minify=${minify})`);
    } finally {
      delete globalThis.__trackBOwnKeys;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('PICT 2-way matrix: all 65 bundler-followup-postmerge.tsv rows pass', async () => {
  const tsvPath = path.resolve(import.meta.dirname, '../../../verification/pict/bundler-followup-postmerge.tsv');
  const lines = fs.readFileSync(tsvPath, 'utf8').trim().split('\n');
  const rows = lines.slice(1).map((line) => {
    const [scenario, format, splitting, minify, treeshake] = line.split('\t');
    return {
      scenario,
      cfg: {
        format,
        splitting: splitting === 'true',
        minify: minify === 'true',
        treeshake: treeshake === 'true',
      },
    };
  });
  assert.equal(rows.length, 65);

  const realGopd = Object.getOwnPropertyDescriptor;
  const savedGopdDesc = Object.getOwnPropertyDescriptor(Object, 'getOwnPropertyDescriptor');

  for (let i = 0; i < rows.length; i++) {
    const { scenario, cfg } = rows[i];
    const tag = `row#${i + 1} ${scenario} ${JSON.stringify(cfg)}`;
    if (scenario === 'destruct_regex_if' || scenario === 'destruct_regex_block') {
      const stmt = scenario === 'destruct_regex_if'
        ? '[count, tail = () => { if (true) /}/.test("x"); }] = [99];'
        : '[count, tail = () => { {} /}/.test("x"); }] = [99];';
      const { value } = await runBundled({
        'bridge.mjs': 'export let count = 7;\n',
        'entry.mjs': `import { count } from "./bridge.mjs";\nexport function run() { let tail, err = null; try { ${stmt} } catch (e) { err = e.name; } return [err, count]; }\n`,
      }, cfg);
      assert.deepEqual(value, ['TypeError', 7], tag);
    } else if (scenario === 'ext_esm_live') {
      const { value } = await runBundled({
        'node_modules/pkg-a/package.json': '{"name":"pkg-a","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg-a/index.mjs': 'export let v = 1;\nexport function bump() { v = 3; }\n',
        'entry.mjs': 'import { v, bump } from "pkg-a";\nexport function run() { const b = v; bump(); return [b, v]; }\n',
      }, cfg, { external: ['pkg-a'] });
      assert.deepEqual(value, [1, 3], tag);
    } else if (scenario === 'ext_local_reexport') {
      const { mod } = await runBundled({
        'node_modules/pkg-a/package.json': '{"name":"pkg-a","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg-a/index.mjs': 'export let v = 1;\nexport function bump() { v = 3; }\n',
        'entry.mjs': 'import { v, bump } from "pkg-a";\nexport { v, bump };\n',
      }, cfg, { external: ['pkg-a'] });
      const b = mod.v;
      mod.bump();
      assert.deepEqual([b, mod.v], [1, 3], tag);
    } else if (scenario === 'cjs_cycle_before' || scenario === 'cjs_cycle_after') {
      delete globalThis.__obsPict;
      const aSrc = scenario === 'cjs_cycle_before'
        ? 'import { n } from "./x.cjs";\nimport "./b.mjs";\nexport function get() { return n; }\nexport const run = () => [globalThis.__obsPict, get()];\n'
        : 'import "./b.mjs";\nimport { n } from "./x.cjs";\nexport function get() { return n; }\nexport const run = () => [globalThis.__obsPict, get()];\n';
      const { value } = await runBundled({
        'x.cjs': 'exports.n = 1;\n',
        'b.mjs': 'import { get } from "./a.mjs";\nglobalThis.__obsPict = get();\n',
        'a.mjs': aSrc,
      }, cfg, { entryRel: 'a.mjs' });
      assert.deepEqual(value, scenario === 'cjs_cycle_before' ? [1, 1] : [undefined, 1], tag);
      delete globalThis.__obsPict;
    } else if (scenario === 'cjs_reexp_cycle_before' || scenario === 'cjs_reexp_cycle_after') {
      delete globalThis.__obsPict;
      const aSrc = scenario === 'cjs_reexp_cycle_before'
        ? 'export { n } from "./x.cjs";\nimport "./b.mjs";\nexport const run = () => [globalThis.__obsPict, 1];\n'
        : 'import { rd } from "./b.mjs";\nexport { n } from "./x.cjs";\nexport const run = () => [globalThis.__obsPict, rd()];\n';
      const { value } = await runBundled({
        'x.cjs': 'exports.n = 1;\n',
        'b.mjs': 'import { n } from "./a.mjs";\nglobalThis.__obsPict = n;\nexport const rd = () => n;\n',
        'a.mjs': aSrc,
      }, cfg, { entryRel: 'a.mjs' });
      assert.deepEqual(value, scenario === 'cjs_reexp_cycle_before' ? [1, 1] : [undefined, 1], tag);
      delete globalThis.__obsPict;
    } else if (scenario === 'ext_star_cond_diamond') {
      const { value } = await runBundled({
        'node_modules/shared/package.json': '{"name":"shared","type":"module","exports":{"browser":"./b.mjs","node":"./n.mjs"}}\n',
        'node_modules/shared/b.mjs': 'export const v = "b";\n',
        'node_modules/shared/n.mjs': 'export const v = "n";\n',
        'node_modules/p1/package.json': '{"name":"p1","type":"module","exports":{"browser":"./b.mjs","node":"./n.mjs"}}\n',
        'node_modules/p1/b.mjs': 'export { v } from "shared";\n',
        'node_modules/p1/n.mjs': 'export { v } from "shared";\n',
        'node_modules/p2/package.json': '{"name":"p2","type":"module","exports":{"browser":"./b.mjs","node":"./n.mjs"}}\n',
        'node_modules/p2/b.mjs': 'export * from "shared";\n',
        'node_modules/p2/n.mjs': 'export * from "shared";\n',
        'barrel.mjs': 'export * from "p1";\nexport * from "p2";\n',
        'entry.mjs': 'import { v } from "./barrel.mjs";\nexport const run = () => v;\n',
      }, cfg, { external: ['p1', 'p2', 'shared'] });
      assert.equal(value, 'n', tag);
    } else if (scenario === 'ext_star_builtin_merge') {
      const { value } = await runBundled({
        'node_modules/base/package.json': '{"name":"base","type":"module","exports":"./index.mjs"}\n',
        'node_modules/base/index.mjs': 'export const v = 42;\n',
        'node_modules/left/package.json': '{"name":"left","type":"module","exports":"./index.mjs"}\n',
        'node_modules/left/index.mjs': 'export * from "base";\n',
        'node_modules/right/package.json': '{"name":"right","type":"module","exports":"./index.mjs"}\n',
        'node_modules/right/index.mjs': 'export { v } from "base";\n',
        'barrel.mjs': 'export * from "left";\nexport * from "right";\nexport * from "node:path";\n',
        'entry.mjs': 'import { v } from "./barrel.mjs";\nexport const run = () => v;\n',
      }, cfg, { external: ['left', 'right', 'base', 'node:path'] });
      assert.equal(value, 42, tag);
    } else if (scenario === 'ext_star_builtin_sep') {
      const { value } = await runBundled({
        'node_modules/p1/package.json': '{"name":"p1","type":"module","exports":"./index.mjs"}\n',
        'node_modules/p1/index.mjs': 'export { sep as v } from "node:path";\n',
        'node_modules/p2/package.json': '{"name":"p2","type":"module","exports":"./index.mjs"}\n',
        'node_modules/p2/index.mjs': 'import { sep } from "path";\nexport { sep as v };\n',
        'barrel.mjs': 'export * from "p1";\nexport * from "p2";\n',
        'entry.mjs': 'import { v } from "./barrel.mjs";\nexport const run = () => typeof v;\n',
      }, cfg, { external: ['p1', 'p2', 'node:path', 'path'] });
      assert.equal(value, 'string', tag);
    } else if (scenario === 'ext_star_live_mut') {
      const { value } = await runBundled({
        'node_modules/pkg-mut/package.json': '{"name":"pkg-mut","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg-mut/index.mjs': 'export let v = 1;\nexport function bump() { v = 3; }\n',
        'node_modules/pkg-other/package.json': '{"name":"pkg-other","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg-other/index.mjs': 'export const other = 9;\n',
        'barrel.mjs': 'export * from "pkg-mut";\nexport * from "pkg-other";\nexport * from "node:path";\n',
        'entry.mjs': 'import { v, bump } from "./barrel.mjs";\nexport function run() { const b = v; bump(); return [b, v]; }\n',
      }, cfg, { external: ['pkg-mut', 'pkg-other', 'node:path'] });
      assert.deepEqual(value, [1, 3], tag);
    } else if (scenario === 'ext_pkg_module_main') {
      const { value } = await runBundled({
        'node_modules/pkg-legacy/package.json': '{"name":"pkg-legacy","main":"./main.mjs","module":"./module.mjs"}\n',
        'node_modules/pkg-legacy/main.mjs': 'export const fromMain = 10;\n',
        'node_modules/pkg-legacy/module.mjs': 'export const v = 999;\n',
        'node_modules/pkg-real/package.json': '{"name":"pkg-real","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg-real/index.mjs': 'export const v = 77;\n',
        'barrel.mjs': 'export * from "pkg-legacy";\nexport * from "pkg-real";\n',
        'entry.mjs': 'import { v } from "./barrel.mjs";\nexport const run = () => v;\n',
      }, cfg, { external: ['pkg-legacy', 'pkg-real'] });
      assert.equal(value, 77, tag);
    } else if (scenario === 'ext_cjs_prim_star') {
      const { value } = await runBundled({
        'node_modules/pkg-prim/package.json': '{"name":"pkg-prim","main":"./index.cjs"}\n',
        'node_modules/pkg-prim/index.cjs': 'module.exports = null;\n',
        'node_modules/pkg-esm/package.json': '{"name":"pkg-esm","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg-esm/index.mjs': 'export const targetVal = 55;\n',
        'barrel.mjs': 'export * from "pkg-prim";\nexport * from "pkg-esm";\n',
        'entry.mjs': 'import { targetVal } from "./barrel.mjs";\nexport const run = () => targetVal;\n',
      }, cfg, { external: ['pkg-prim', 'pkg-esm'] });
      assert.equal(value, 55, tag);
    } else if (scenario === 'ternary_dot_num') {
      const { value } = await runBundled({
        'dep.mjs': 'export const n = 3;\n',
        'entry.mjs': 'import { n as divisor } from "./dep.mjs";\nexport const run = () => false?.5:{ valueOf() { return 12 } } / divisor / 2;\n',
      }, cfg);
      assert.equal(value, 2, tag);
    } else if (scenario === 'cjs_getter_single_read') {
      globalThis.__pictReads = 0;
      const { value } = await runBundled({
        'dep.cjs': 'exports.x = 1;\nObject.defineProperty(module, "exports", { get() { globalThis.__pictReads++; return exports; } });\n',
        'entry.mjs': 'import { x } from "./dep.cjs";\nimport * as ns from "./dep.cjs";\nexport const run = () => [x, ns.x, globalThis.__pictReads];\n',
      }, cfg);
      assert.deepEqual(value, [1, 1, 1], tag);
      delete globalThis.__pictReads;
    } else if (scenario === 'cjs_gopd_restore') {
      globalThis.__realGopd = realGopd;
      Object.getOwnPropertyDescriptor = (o, k) => (k === 'x' ? { value: 99, enumerable: true } : realGopd(o, k));
      try {
        const { value } = await runBundled({
          'dep.cjs': 'exports.x = 1;\n',
          'restore.mjs': 'Object.getOwnPropertyDescriptor = globalThis.__realGopd;\n',
          'entry.mjs': 'import "./dep.cjs";\nimport "./restore.mjs";\nimport { x } from "./dep.cjs";\nexport const run = () => x;\n',
        }, cfg);
        assert.equal(value, 1, tag);
      } finally {
        Object.defineProperty(Object, 'getOwnPropertyDescriptor', savedGopdDesc);
        delete globalThis.__realGopd;
      }
    } else if (scenario === 'obj_proto_value_pollute') {
      try {
        delete Object.prototype.value;
        const { value } = await runBundled({
          'dep.cjs': 'exports.x = 1;\nObject.defineProperty(exports, "y", { enumerable: true, get() { return 7; } });\nObject.prototype.value = 91;\n',
          'entry.mjs': 'import * as ns from "./dep.cjs";\nexport function run() { const r = [ns.x, ns.y]; delete Object.prototype.value; return r; }\n',
        }, cfg);
        assert.deepEqual(value, [1, 7], tag);
      } finally {
        delete Object.prototype.value;
      }
    } else if (scenario === 'this_kw_prop_obj') {
      const { value } = await runBundled({
        'dep.mjs': 'export const x = 4;\nexport function f() { return { function: { x: this.x } }.function.x; }\n',
        'entry.mjs': 'import * as ns from "./dep.mjs";\nexport const run = () => ns.f();\n',
      }, cfg);
      assert.equal(value, 4, tag);
    } else if (scenario === 'dyn_import_cjs_star_lazy') {
      globalThis.__pictOwnKeys = 0;
      try {
        const { value } = await runBundled({
          'dep.cjs': 'const raw = { a: 10 };\nexports.a = 10;\nmodule.exports = new Proxy(raw, { ownKeys(t) { globalThis.__pictOwnKeys++; return Reflect.ownKeys(t); }, getOwnPropertyDescriptor(t, k) { return Reflect.getOwnPropertyDescriptor(t, k); } });\n',
          'target.mjs': 'export const fixed = 5;\nexport * from "./dep.cjs";\n',
          'entry.mjs': 'import { fixed } from "./target.mjs";\nexport const load = () => import("./target.mjs");\nexport { fixed };\n',
        }, cfg, {
          afterLoad: async (mod) => {
            const beforeKeys = globalThis.__pictOwnKeys;
            const ns = await mod.load();
            return [mod.fixed, beforeKeys, ns.a];
          },
        });
        assert.deepEqual(value, [5, 0, 10], tag);
      } finally {
        delete globalThis.__pictOwnKeys;
      }
    } else {
      assert.fail(`Unknown PICT scenario: ${scenario}`);
    }
  }
});

test('Round 1 review fixes: catch parameter and label shadowing of external/CJS imports across all configs', async () => {
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'dep.cjs': 'exports.x = 1;\n',
      'entry.mjs': `
        import { error, warn } from "node:console";
        import { x } from "./dep.cjs";
        export function run() {
          let r1, r2, r3 = 0, r4;
          try { throw new Error("boom"); } catch (error) { r1 = error.message; }
          try { throw { warn: "destr" }; } catch ({ warn }) { r2 = warn; }
          error: for (let i = 0; i < 3; i++) {
            if (i === 1) continue error;
            r3 += 10;
            if (i === 2) break error;
          }
          try { throw 10; } catch (x) { x = 2; x++; r4 = x; }
          return [r1, r2, r3, r4, x, typeof error, typeof warn];
        }
      `,
    }, cfg);
    assert.deepEqual(value, ['boom', 'destr', 20, 3, 1, 'function', 'function'], JSON.stringify(cfg));
  }
});

test('Round 1 review fixes: userland trailing-slash and non-builtin subpath packages bundle from node_modules', async () => {
  for (const cfg of SIX_CONFIGS) {
    const { value, chunks } = await runBundled({
      'node_modules/buffer/package.json': '{"name":"buffer","main":"index.js"}\n',
      'node_modules/buffer/index.js': 'exports.Buffer = { from: (s) => "userland:" + s };\n',
      'node_modules/events/package.json': '{"name":"events","main":"index.js"}\n',
      'node_modules/events/index.js': 'exports.tag = "events-userland";\n',
      'node_modules/util/util.js': 'exports.helper = () => "util-subpath";\n',
      'cjs-user.cjs': 'const b = require("buffer/");\nmodule.exports = b.Buffer.from("cjs");\n',
      'entry.mjs': `
        import { Buffer } from "buffer/";
        import { tag } from "events/";
        import { helper } from "util/util.js";
        import cjsVal from "./cjs-user.cjs";
        import { readFile } from "fs/promises";
        import { sep } from "node:path";
        export function run() {
          return [Buffer.from("esm"), tag, helper(), cjsVal, typeof readFile, typeof sep];
        }
      `,
    }, cfg, { resolveNodeModules: true });
    assert.deepEqual(value, ['userland:esm', 'events-userland', 'util-subpath', 'userland:cjs', 'function', 'string'], JSON.stringify(cfg));
    for (const ch of chunks) {
      assert.doesNotMatch(ch.code, /["']buffer\/["']/);
      assert.doesNotMatch(ch.code, /["']events\/["']/);
      assert.doesNotMatch(ch.code, /["']util\/util\.js["']/);
    }
  }
});

test('Round 1 review fixes: CJS output keeps external ESM live while snapshotting plain external CommonJS named imports', async () => {
  for (const minify of [false, true]) {
    const cfg = { format: 'cjs', splitting: false, minify };
    const { value } = await runBundled({
      'node_modules/ext-esm/package.json': '{"name":"ext-esm","type":"module","exports":"./index.mjs"}\n',
      'node_modules/ext-esm/index.mjs': 'export let n = 1;\nexport function bump() { return ++n; }\n',
      'node_modules/ext-cjs/package.json': '{"name":"ext-cjs","main":"./index.cjs"}\n',
      'node_modules/ext-cjs/index.cjs': 'exports.n = 1;\nexports.bump = () => ++exports.n;\nObject.defineProperty(exports, "unusedTrap", { enumerable: true, get() { throw new Error("unused getter triggered"); } });\n',
      'entry.mjs': `
        import { n as esmN, bump as esmBump } from "ext-esm";
        import { n as cjsN, bump as cjsBump } from "ext-cjs";
        export function run() {
          const eBefore = esmN;
          esmBump();
          const cBefore = cjsN;
          cjsBump();
          return [eBefore, esmN, cBefore, cjsN];
        }
      `,
    }, cfg, { external: ['ext-esm', 'ext-cjs'] });
    assert.deepEqual(value, [1, 2, 1, 1], `minify=${minify}`);
  }
});

test('Round 1 review fixes: direct eval with aliased re-exported external import and >=80-char external import collision', async () => {
  // Aliased external re-export (`local` -> `value` -> `x`) with direct `eval("x")` must reject at build time, never emit ReferenceError
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      assert.throws(() => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-eval-ext-'));
        try {
          fs.writeFileSync(path.join(dir, 'relay.mjs'), 'import { v as local } from "pkg";\nexport { local as value };\n');
          fs.writeFileSync(path.join(dir, 'entry.mjs'), 'import { value as x } from "./relay.mjs";\nexport function run() { return [x, eval("x")]; }\n');
          bundle({
            entry: path.join(dir, 'entry.mjs'),
            cwd: dir,
            outDir: path.join(dir, 'dist'),
            format: 'esm',
            splitting,
            minify,
            external: ['pkg'],
          });
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }, /calls eval\(\) directly/);
    }
  }

  // Matching local name (`local` -> `value` -> `local`) with direct `eval("local")` succeeds in ESM output
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const { value } = await runBundled({
        'node_modules/pkg/package.json': '{"name":"pkg","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pkg/index.mjs': 'export const v = 42;\n',
        'relay.mjs': 'import { v as local } from "pkg";\nexport { local as value };\n',
        'entry.mjs': 'import { value as local } from "./relay.mjs";\nexport function run() { return [local, eval("local")]; }\n',
      }, { format: 'esm', splitting, minify }, { external: ['pkg'] });
      assert.deepEqual(value, [42, 42]);
    }
  }

  // >=85-byte external import local name collision across 3 live modules terminates immediately and runs accurately
  const longIdent = 'veryLongExternalImportIdentifierNameExceedingEightyBytesForCollisionTerminationCheck_alpha';
  assert.ok(longIdent.length >= 85);
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'node_modules/pkg-a/index.mjs': 'export const v = 10;\n',
      'node_modules/pkg-a/package.json': '{"name":"pkg-a","type":"module","exports":"./index.mjs"}\n',
      'node_modules/pkg-b/index.mjs': 'export const v = 20;\n',
      'node_modules/pkg-b/package.json': '{"name":"pkg-b","type":"module","exports":"./index.mjs"}\n',
      'node_modules/pkg-c/index.mjs': 'export const v = 12;\n',
      'node_modules/pkg-c/package.json': '{"name":"pkg-c","type":"module","exports":"./index.mjs"}\n',
      'm1.mjs': `import { v as ${longIdent} } from "pkg-a";\nexport const a = () => ${longIdent};\n`,
      'm2.mjs': `import { v as ${longIdent} } from "pkg-b";\nexport const b = () => ${longIdent};\n`,
      'entry.mjs': `import { v as ${longIdent} } from "pkg-c";\nimport { a } from "./m1.mjs";\nimport { b } from "./m2.mjs";\nexport const run = () => a() + b() + ${longIdent};\n`,
    }, cfg, { external: ['pkg-a', 'pkg-b', 'pkg-c'] });
    assert.equal(value, 42, JSON.stringify(cfg));
  }
});

test('Round 1 review fixes: Object.prototype.get/set pollution resistance on namespace getOwnPropertyDescriptor traps', async () => {
  for (const cfg of SIX_CONFIGS) {
    try {
      const { value } = await runBundled({
        'node_modules/ext-ns/package.json': '{"name":"ext-ns","type":"module","exports":"./index.mjs"}\n',
        'node_modules/ext-ns/index.mjs': 'export const extVal = 9;\n',
        'barrel.mjs': 'export const ownVal = 3;\nexport * from "ext-ns";\n',
        'entry.mjs': `
          import * as ns from "./barrel.mjs";
          export function run() {
            Object.prototype.get = function () { return 999; };
            Object.prototype.set = function () {};
            try {
              const keys = Object.keys(ns);
              const copy = { ...ns };
              const json = JSON.stringify(ns);
              return [keys, copy.ownVal, copy.extVal, json];
            } finally {
              delete Object.prototype.get;
              delete Object.prototype.set;
            }
          }
        `,
      }, cfg, { external: ['ext-ns'] });
      assert.deepEqual(value, [['extVal', 'ownVal'], 3, 9, '{"extVal":9,"ownVal":3}'], JSON.stringify(cfg));
    } finally {
      delete Object.prototype.get;
      delete Object.prototype.set;
    }
  }
});

test('Round 2 review fixes: statement label after case/ternary-case and external CommonJS with Symbol.toStringTag === "Module"', async () => {
  // 1. `case 0: lbl: for (;;) break lbl;` and `case c ? 0 : 1: lbl:` with CJS, external, and renamed ESM imports across all configs
  for (const cfg of EIGHT_CONFIGS) {
    const useExt = cfg.format !== 'iife';
    const { value } = await runBundled({
      'dep.cjs': 'exports.bar = 2;\n',
      'a.mjs': 'export const clash = 10;\n',
      'b.mjs': 'import { clash } from "./a.mjs";\nexport const readA = () => clash;\n',
      ...(useExt ? {
        'node_modules/ext-lbl/package.json': '{"name":"ext-lbl","main":"./index.cjs"}\n',
        'node_modules/ext-lbl/index.cjs': 'exports.extLbl = 5;\n',
      } : {
        'ext-fallback.mjs': 'export const extLbl = 5;\n',
      }),
      'entry.mjs': `
        import { bar } from "./dep.cjs";
        import { readA } from "./b.mjs";
        import { extLbl } from ${useExt ? '"ext-lbl"' : '"./ext-fallback.mjs"'};
        const clash = 20;
        export function run() {
          let total = 0;
          const cond = true;
          switch (0) {
            case 0:
              bar: for (;;) {
                total += bar;
                break bar;
              }
              break;
          }
          switch (1) {
            case cond ? 1 : 0:
              extLbl: for (;;) {
                total += extLbl;
                break extLbl;
              }
              break;
          }
          switch (2) {
            case 2:
              clash: for (;;) {
                total += clash + readA();
                break clash;
              }
              break;
          }
          return total;
        }
      `,
    }, cfg, useExt ? { external: ['ext-lbl'] } : {});
    assert.equal(value, 37, JSON.stringify(cfg));
  }

  // 2. Plain CommonJS external with own `[Symbol.toStringTag]: "Module"` keeps default = module.exports and snapshots own data properties
  for (const minify of [false, true]) {
    const { value } = await runBundled({
      'node_modules/fake-tag-cjs/package.json': '{"name":"fake-tag-cjs","main":"./index.cjs"}\n',
      'node_modules/fake-tag-cjs/index.cjs': 'const pkg = { n: 1, bump() { pkg.n++; }, [Symbol.toStringTag]: "Module" };\nmodule.exports = pkg;\n',
      'entry.mjs': `
        import val, { n, bump } from "fake-tag-cjs";
        import * as ns from "fake-tag-cjs";
        import { nsRef } from "./reexp.mjs";
        export function run() {
          const before = n;
          bump();
          return [before, n, val.n, val[Symbol.toStringTag], ns.default === val, nsRef.default === val, ns.n];
        }
      `,
      'reexp.mjs': 'export * as nsRef from "fake-tag-cjs";\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['fake-tag-cjs'] });
    assert.deepEqual(value, [1, 1, 2, 'Module', true, true, 1], `minify=${minify}`);

    // Throwing `process.getBuiltinModule` fallback safety for both tagged CJS and genuine external ESM (no default, live mutable named, shared MNO identity)
    const origGetBuiltin = process.getBuiltinModule;
    try {
      process.getBuiltinModule = () => { throw new Error('blocked builtin'); };
      const { value: fbVal } = await runBundled({
        'node_modules/plain-cjs/package.json': '{"name":"plain-cjs","main":"./index.cjs"}\n',
        'node_modules/plain-cjs/index.cjs': 'module.exports = { x: 7, [Symbol.toStringTag]: "Module" };\n',
        'node_modules/pure-esm/package.json': '{"name":"pure-esm","type":"module","exports":"./index.mjs"}\n',
        'node_modules/pure-esm/index.mjs': 'export let live = 10;\nexport function inc() { live += 5; }\n',
        'reexp-esm.mjs': 'export * as esmNs2 from "pure-esm";\n',
        'entry.mjs': `
          import def, * as ns from "plain-cjs";
          import { live, inc } from "pure-esm";
          import * as esmNs1 from "pure-esm";
          import { esmNs2 } from "./reexp-esm.mjs";
          export function run() {
            const before = live;
            inc();
            return [def.x, ns.default === def, before, live, "default" in esmNs1, esmNs1 === esmNs2, esmNs1.live];
          }
        `,
      }, { format: 'cjs', splitting: false, minify }, { external: ['plain-cjs', 'pure-esm'] });
      assert.deepEqual(fbVal, [7, true, 10, 15, false, true, 15], `fallback minify=${minify}`);
    } finally {
      process.getBuiltinModule = origGetBuiltin;
    }
  }
});

test('Round 5 review fixes: external CJS getter/missing snapshot, cycle init cases + PICT, destructuring regex 6 constructs, and semantic conditional exports', async () => {
  // #1: External CJS getter & missing property snapshotting in CJS output (and all 6 configs)
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'node_modules/pkg-r5-1/package.json': '{"name":"pkg-r5-1","main":"./index.cjs"}\n',
      'node_modules/pkg-r5-1/index.cjs': 'let n = 1, calls = 0;\nconst def = Object.defineProperty;\nexports.v = 0;\nexports.late = 0;\ndelete exports.late;\ndef(exports, "v", {\n  enumerable: true,\n  get: function () { calls++; return n; }\n});\nexports.bump = () => { n = 3; exports.late = 9; };\nexports.getCalls = () => calls;\n',
      'entry.mjs': 'import { v, late, bump, getCalls } from "pkg-r5-1";\nexport function run() { const b1 = v, l1 = late; bump(); return [b1, v, v, getCalls(), l1, late]; }\n',
    }, cfg, { external: ['pkg-r5-1'] });
    assert.deepEqual(value, [1, 1, 1, 1, undefined, undefined], `#1 ${JSON.stringify(cfg)}`);
  }

  // #2: Cycle initialization matrix driven by PICT (verification/pict/bundler-round5-cycle.tsv)
  const pictRows = fs.readFileSync(new URL('../../../verification/pict/bundler-round5-cycle.tsv', import.meta.url), 'utf8')
    .trim().split('\n').slice(1).map(l => {
      const [format, depKind, order, minify] = l.split('\t');
      return { format, depKind, order, minify: minify === 'true' };
    });
  for (const row of pictRows) {
    const cfg = row.format === 'split-esm'
      ? { format: 'esm', splitting: true, minify: row.minify }
      : { format: row.format, splitting: false, minify: row.minify };
    if (row.depKind === 'internal_cjs_ns') {
      const entrySrc = row.order === 'before_cycle'
        ? 'import * as n from "./x.cjs";\nimport "./b.mjs";\nexport function get() { return n?.n; }\nexport function run() { return [globalThis.__r5Obs, get()]; }\n'
        : 'import "./b.mjs";\nimport * as n from "./x.cjs";\nexport function get() { return n?.n; }\nexport function run() { return [globalThis.__r5Obs, get()]; }\n';
      const { value } = await runBundled({
        'entry.mjs': entrySrc,
        'b.mjs': 'import { get } from "./entry.mjs";\nglobalThis.__r5Obs = get();\n',
        'x.cjs': 'exports.n = 1;\n',
      }, cfg);
      assert.deepEqual(value, [row.order === 'before_cycle' ? 1 : undefined, 1], `PICT ${JSON.stringify(row)}`);
    } else if (row.depKind === 'internal_cjs_reexp_ns') {
      const entrySrc = row.order === 'before_cycle'
        ? 'export * as ns from "./x.cjs";\nimport "./b.mjs";\nexport function run() { return [globalThis.__r5Obs, globalThis.__r5Ref?.n]; }\n'
        : 'import "./b.mjs";\nexport * as ns from "./x.cjs";\nexport function run() { return [globalThis.__r5Obs, globalThis.__r5Ref?.n]; }\n';
      const { value } = await runBundled({
        'entry.mjs': entrySrc,
        'b.mjs': 'import * as e from "./entry.mjs";\nglobalThis.__r5Obs = e.ns?.n;\nglobalThis.__r5Ref = e.ns;\n',
        'x.cjs': 'exports.n = 1;\n',
      }, cfg);
      assert.deepEqual(value, [row.order === 'before_cycle' ? 1 : undefined, 1], `PICT ${JSON.stringify(row)}`);
    } else if (row.depKind === 'internal_cjs_multi_imp') {
      const { value } = await runBundled({
        'entry.mjs': 'import { n as a } from "./x.cjs";\nimport "./b.mjs";\nimport { n as b } from "./x.cjs";\nexport function get() { return [a, b]; }\nexport function run() { return [globalThis.__r5Obs, get()]; }\n',
        'b.mjs': 'import { get } from "./entry.mjs";\nglobalThis.__r5Obs = get();\n',
        'x.cjs': 'exports.n = 1;\n',
      }, cfg);
      assert.deepEqual(value, [[1, 1], [1, 1]], `PICT ${JSON.stringify(row)}`);
    } else if (row.depKind === 'external_esm') {
      const entrySrc = row.order === 'before_cycle'
        ? 'import { x } from "ext-r5-e";\nimport "./b.mjs";\nexport function get() { return x; }\nexport function run() { return [globalThis.__r5Obs, get()]; }\n'
        : 'import "./b.mjs";\nimport { x } from "ext-r5-e";\nexport function get() { return x; }\nexport function run() { return [globalThis.__r5Obs, get()]; }\n';
      const { value } = await runBundled({
        'node_modules/ext-r5-e/package.json': '{"name":"ext-r5-e","type":"module","exports":"./index.mjs"}\n',
        'node_modules/ext-r5-e/index.mjs': 'export const x = 42;\n',
        'entry.mjs': entrySrc,
        'b.mjs': 'import { get } from "./entry.mjs";\ntry { globalThis.__r5Obs = get(); } catch (e) { globalThis.__r5Obs = e.name; }\n',
      }, cfg, { external: ['ext-r5-e'] });
      if (cfg.format === 'cjs') {
        assert.deepEqual(value, [row.order === 'before_cycle' ? 42 : 'ReferenceError', 42], `PICT ${JSON.stringify(row)}`);
      } else {
        assert.deepEqual(value, [42, 42], `PICT ${JSON.stringify(row)}`);
      }
    }
  }

  // #3: Destructuring import write rejection with regex after 6 constructs
  for (const pre of ['function f() {}', 'function* g() {}', 'async function af() {}', 'class C {}', 'lbl: {}', 'debugger']) {
    for (const cfg of SIX_CONFIGS) {
      const { value } = await runBundled({
        'dep.mjs': 'export let count = 7;\n',
        'entry.mjs': `import { count } from "./dep.mjs";\nexport function run() { let tail; try { [count, tail = () => { ${pre}\n /}/.test("x"); }] = [99]; return ["no-throw", count]; } catch (e) { return [e.name, count]; } }\n`,
      }, cfg);
      assert.deepEqual(value, ['TypeError', 7], `#3 (${pre}) ${JSON.stringify(cfg)}`);
    }
  }

  // #4: Semantically equivalent conditional exports with different tree shapes
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'node_modules/base-r5/package.json': '{"name":"base-r5","type":"module","exports":{"./b":"./b.mjs","./n":"./n.mjs"}}\n',
      'node_modules/base-r5/b.mjs': 'export const v = 11;\n',
      'node_modules/base-r5/n.mjs': 'export const v = 22;\n',
      'node_modules/p1-r5/package.json': '{"name":"p1-r5","type":"module","exports":{"browser":"./b.mjs","node":"./n.mjs","default":"./n.mjs"}}\n',
      'node_modules/p1-r5/b.mjs': 'export { v } from "base-r5/b";\n',
      'node_modules/p1-r5/n.mjs': 'export { v } from "base-r5/n";\n',
      'node_modules/p2-r5/package.json': '{"name":"p2-r5","type":"module","exports":{"browser":"./b.mjs","default":{"default":"./n.mjs"}}}\n',
      'node_modules/p2-r5/b.mjs': 'export { v } from "base-r5/b";\n',
      'node_modules/p2-r5/n.mjs': 'export { v } from "base-r5/n";\n',
      'barrel.mjs': 'export * from "p1-r5";\nexport * from "p2-r5";\n',
      'entry.mjs': 'import { v } from "./barrel.mjs";\nimport * as ns from "./barrel.mjs";\nexport function run() { return [v, ns.v]; }\n',
    }, cfg, { external: ['p1-r5', 'p2-r5', 'base-r5'] });
    assert.deepEqual(value, [22, 22], `#4 ${JSON.stringify(cfg)}`);
  }

  // R1 review fixes:
  // 1) Shared __extSnap getter memoization across multiple imports of the same external CJS module
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'node_modules/pkg-r5-shared/package.json': '{"name":"pkg-r5-shared","main":"./index.cjs"}\n',
      'node_modules/pkg-r5-shared/index.cjs': 'let n = 0;\nconst def = Object.defineProperty;\nexports.v = 0;\ndef(exports, "v", { enumerable: true, get() { return ++n; } });\n',
      'entry.mjs': 'import { v as a } from "pkg-r5-shared";\nimport { v as b } from "pkg-r5-shared";\nexport function run() { return [a, b, a]; }\n',
    }, cfg, { external: ['pkg-r5-shared'] });
    assert.deepEqual(value, [1, 1, 1], `R1 shared getter memoization ${JSON.stringify(cfg)}`);
  }

  // 2) Lazy CJS namespace Proxy must not throw when Object.preventExtensions(ns) is called before CJS evaluates,
  //    and get / has / ownKeys / getOwnPropertyDescriptor must remain consistent after evaluation (R2 Sol #2)
  for (const minify of [false, true]) {
    const { value } = await runBundled({
      'entry.mjs': 'import "./b.mjs";\nexport * as ns from "./x.cjs";\nexport function run() { const r = globalThis.__r5Ref; return [globalThis.__r5Pre, r?.n, "n" in r, Reflect.ownKeys(r).includes("n"), Object.getOwnPropertyDescriptor(r, "n")?.value]; }\n',
      'b.mjs': 'import * as e from "./entry.mjs";\nObject.preventExtensions(e.ns);\nglobalThis.__r5Pre = e.ns?.n;\nglobalThis.__r5Ref = e.ns;\n',
      'x.cjs': 'exports.n = 77;\n',
    }, { format: 'esm', splitting: true, minify });
    assert.deepEqual(value, [undefined, 77, true, true, 77], `R2 lazy CJS proxy preventExtensions minify=${minify}`);
  }

  // 3) Split ESM CJS namespace keys must freeze on CJS evaluation completion, not leak post-eval mutations (R2 Sol #1)
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'x.cjs': 'exports.n = 1;\nexports.addLate = () => { exports.late = 9; };\n',
      'entry.mjs': 'import * as ns from "./x.cjs";\nimport { addLate } from "./x.cjs";\nexport function run() { addLate(); return [Object.isExtensible(ns), Reflect.ownKeys(ns).includes("n"), Reflect.ownKeys(ns).includes("late")]; }\n',
    }, cfg);
    assert.deepEqual(value, [false, true, false], `R2/R3 CJS ns snapshot & isExtensible ${JSON.stringify(cfg)}`);
  }

  // 4) R3 Sol #1 + Terra #1: 70 long CJS export names must not overflow fixed buffer in split ESM namespace proxy
  {
    const cjsLines = Array.from({ length: 70 }, (_, idx) => `exports.longExportPropertyName_${idx} = ${idx};`).join('\n') + '\n';
    const { value } = await runBundled({
      'many.cjs': cjsLines,
      'entry.mjs': 'import * as ns from "./many.cjs";\nexport function run() { return [Object.keys(ns).filter(k => k.startsWith("longExportPropertyName_")).length, ns.longExportPropertyName_69]; }\n',
    }, { format: 'esm', splitting: true, minify: false });
    assert.deepEqual(value, [70, 69], 'R3 70 long CJS export names');
  }

  // 5) R3 Sol #2: preventExtensions in cycle with dead-branch static export `if (false) exports.ghost = 1` must not throw on Object.keys
  {
    const { value } = await runBundled({
      'entry.mjs': 'import "./b.mjs";\nexport * as ns from "./x.cjs";\nexport function run() { const r = globalThis.__r5Ref; return [r.n, Object.keys(r).includes("n"), Object.isExtensible(r)]; }\n',
      'b.mjs': 'import * as e from "./entry.mjs";\nObject.preventExtensions(e.ns);\nglobalThis.__r5Ref = e.ns;\n',
      'x.cjs': 'exports.n = 77;\nif (false) exports.ghost = 1;\n',
    }, { format: 'esm', splitting: true, minify: false });
    assert.deepEqual(value, [77, true, false], 'R3 preventExtensions with dead-branch ghost export');
  }

  // 6) R4 Sol #2: external CJS Proxy get trap must be respected by __extSnap when descriptor value is unchanged
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'node_modules/pkg-r5-proxy/package.json': '{"name":"pkg-r5-proxy","main":"./index.cjs"}\n',
      'node_modules/pkg-r5-proxy/index.cjs': 'exports.v = 1;\nmodule.exports = new Proxy({ v: 1 }, { get(t, k, r) { return k === "v" ? 2 : Reflect.get(t, k, r); } });\n',
      'entry.mjs': 'import { v } from "pkg-r5-proxy";\nexport function run() { return v; }\n',
    }, cfg, { external: ['pkg-r5-proxy'] });
    assert.equal(value, 2, `R4 external CJS Proxy get trap ${JSON.stringify(cfg)}`);
  }
});

test('Follow-up 9-category fixes (#1, #3, #4, #5, #6): external CJS cycle, ASI readonly import, internal CJS namespace reflection, eager __extSnap, and conditional exports convergence', async () => {
  // #1 [Regression]: external CJS imported after circular dependency must return [undefined, 1] in CJS output (not TDZ ReferenceError)
  for (const cfg of [
    { format: 'cjs', splitting: false, minify: false },
    { format: 'cjs', splitting: false, minify: true },
    { format: 'esm', splitting: true, minify: false },
    { format: 'esm', splitting: true, minify: true },
  ]) {
    const { value } = await runBundled({
      'node_modules/pkg-f1/package.json': '{"name":"pkg-f1","main":"./i.cjs"}\n',
      'node_modules/pkg-f1/i.cjs': 'exports.n = 1;\n',
      'b.mjs': 'import { get } from "./entry.mjs";\nglobalThis.__f1Obs = get();\n',
      'entry.mjs': 'import "./b.mjs";\nimport { n as value } from "pkg-f1";\nexport function get() { return value; }\nexport function run() { const r = [globalThis.__f1Obs, get()]; delete globalThis.__f1Obs; return r; }\n',
    }, cfg, { external: ['pkg-f1'] });
    assert.deepEqual(value, [undefined, 1], `#1 external CJS after cycle ${JSON.stringify(cfg)}`);
  }

  // #3: ASI statement starts (`0\nfunction`, `0\nclass`, `0\nlbl:`) and nested class heritage in destructuring default must still block readonly import writes
  for (const [label, inner] of [
    ['asi-function', '0\nfunction f() {} /}/.test("x");'],
    ['asi-class', '0\nclass C {} /}/.test("x");'],
    ['asi-label', '0\nlbl: {} /}/.test("x");'],
    ['block-comment-nl', '0 /*\n*/ function f() {} /}/.test("x");'],
    ['nested-class-extends', 'class A extends class B {} {} /}/.test("x");'],
  ]) {
    for (const cfg of SIX_CONFIGS) {
      const { value } = await runBundled({
        'dep.mjs': 'export let count = 7;\nexport const read = () => count;\n',
        'entry.mjs': `import { count, read } from "./dep.mjs";\nexport function run() { let tail, error = null; try { [count, tail = () => { ${inner} }] = [99]; } catch (e) { error = e.name; } return [error, count, read()]; }\n`,
      }, cfg);
      assert.deepEqual(value, ['TypeError', 7, 7], `#3 ${label} ${JSON.stringify(cfg)}`);
    }
  }

  // #4: internal CJS namespace imported after cycle must be initialized across all formats and match Node pre-eval reflection
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'x.cjs': 'exports.n = 1;\n',
      'b.mjs': [
        'import { get } from "./entry.mjs";',
        'const n = get();',
        'const sealOk = (() => { try { Object.seal(n); return true; } catch { return false; } })();',
        'globalThis.__f4 = { ref: n, hasN: "n" in n, val: n.n, ext: Object.isExtensible(n), cfg: Object.getOwnPropertyDescriptor(n, "n")?.configurable, del: Reflect.deleteProperty(n, "n"), sealOk };',
      ].join('\n') + '\n',
      'entry.mjs': [
        'import "./b.mjs";',
        'import * as n from "./x.cjs";',
        'export function get() { return n; }',
        'export function run() { const f = globalThis.__f4; delete globalThis.__f4; return [f.ref === n, f.hasN, f.val, n.n, f.ext, f.cfg, f.del, f.sealOk]; }',
      ].join('\n') + '\n',
    }, cfg);
    assert.deepEqual(value, [true, true, undefined, 1, false, false, false, true], `#4 internal CJS namespace cycle reflection ${JSON.stringify(cfg)}`);
  }

  // #5: external CJS named import must snapshot getter before later mutation and memoize mutating Proxy get trap
  for (const cfg of SIX_CONFIGS) {
    const { value: v1 } = await runBundled({
      'node_modules/pkg-f5-get/package.json': '{"name":"pkg-f5-get","main":"./i.cjs"}\n',
      'node_modules/pkg-f5-get/i.cjs': 'let n = 1;\nexports.v = 0;\nObject.defineProperty(exports, "v", { enumerable: true, get() { return n; } });\nexports.bump = () => { n = 3; };\n',
      'entry.mjs': 'import { v, bump } from "pkg-f5-get";\nexport function run() { bump(); return v; }\n',
    }, cfg, { external: ['pkg-f5-get'] });
    assert.equal(v1, 1, `#5 eager getter snapshot before bump ${JSON.stringify(cfg)}`);

    const { value: v2 } = await runBundled({
      'node_modules/pkg-f5-proxy/package.json': '{"name":"pkg-f5-proxy","main":"./i.cjs"}\n',
      'node_modules/pkg-f5-proxy/i.cjs': 'let n = 0;\nexports.v = 0;\nmodule.exports = new Proxy({ v: 1 }, { get(t, k, r) { return k === "v" ? ++n : Reflect.get(t, k, r); } });\n',
      'entry.mjs': 'import { v } from "pkg-f5-proxy";\nexport function run() { return [v, v, v]; }\n',
    }, cfg, { external: ['pkg-f5-proxy'] });
    assert.deepEqual(v2, [1, 1, 1], `#5 mutating Proxy get trap memoization ${JSON.stringify(cfg)}`);
  }

  // #6: conditional exports converging in normal Node (`node`/`default` same origin, only `browser` differs)
  for (const cfg of SIX_CONFIGS) {
    const files = {
      'node_modules/base-f6/package.json': '{"name":"base-f6","type":"module","exports":{"./node":"./node.mjs","./browser":"./browser.mjs"}}\n',
      'node_modules/base-f6/node.mjs': 'export const x = 22;\n',
      'node_modules/base-f6/browser.mjs': 'export const x = 11;\n',
      'node_modules/pkg-f6-a/package.json': '{"name":"pkg-f6-a","type":"module","exports":{".":{"node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-f6-a/node.mjs': 'export * from "base-f6/node";\n',
      'node_modules/pkg-f6-b/package.json': '{"name":"pkg-f6-b","type":"module","exports":{".":{"browser":"./browser.mjs","node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-f6-b/node.mjs': 'export * from "base-f6/node";\n',
      'node_modules/pkg-f6-b/browser.mjs': 'export * from "base-f6/browser";\n',
      'bridge.mjs': 'export * from "pkg-f6-a";\nexport * from "pkg-f6-b";\n',
      'entry.mjs': 'import * as ns from "./bridge.mjs";\nexport function run() { return ["x" in ns, ns.x]; }\n',
    };
    const { value } = await runBundled(files, cfg, { external: ['pkg-f6-a', 'pkg-f6-b'] });
    assert.deepEqual(value, [true, 22], `#6 conditional exports converge in normal Node ${JSON.stringify(cfg)}`);
  }

  // R1 review fixes:
  // a) CJS entry requiring an ESM module that namespace-imports internal CJS must not duplicate `const __ns_...`
  for (const cfg of [
    { format: 'esm', splitting: false, minify: false },
    { format: 'esm', splitting: false, minify: true },
    { format: 'cjs', splitting: false, minify: false },
    { format: 'cjs', splitting: false, minify: true },
    { format: 'iife', splitting: false, minify: false },
    { format: 'iife', splitting: false, minify: true },
  ]) {
    const { value } = await runBundled({
      'leaf.cjs': 'exports.v = 123;\n',
      'mid.mjs': 'import * as ns from "./leaf.cjs";\nexport function read() { return ns.v; }\n',
      'entry.cjs': 'const m = require("./mid.mjs");\nexports.run = () => m.read();\n',
      'entry.mjs': 'import e from "./entry.cjs";\nexport function run() { return e.run(); }\n',
    }, cfg);
    assert.equal(value, 123, `R1 CJS->ESM->CJS namespace no duplicate const ${JSON.stringify(cfg)}`);
  }

  // b) Dual package (`import` -> `.mjs`, `require` -> `.cjs`) imported after cycle in CJS output must resolve via `require` (`[undefined, 1]`)
  for (const minify of [false, true]) {
    const { value } = await runBundled({
      'node_modules/pkg-r1-dual/package.json': JSON.stringify({
        name: 'pkg-r1-dual',
        exports: { '.': { import: './esm.mjs', require: './cjs.cjs' } },
      }) + '\n',
      'node_modules/pkg-r1-dual/esm.mjs': 'export const n = 2;\n',
      'node_modules/pkg-r1-dual/cjs.cjs': 'exports.n = 1;\n',
      'b.mjs': 'import { get } from "./entry.mjs";\nglobalThis.__r1Dual = get();\n',
      'entry.mjs': 'import "./b.mjs";\nimport { n as value } from "pkg-r1-dual";\nexport function get() { return value; }\nexport function run() { const r = [globalThis.__r1Dual, get()]; delete globalThis.__r1Dual; return r; }\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r1-dual'] });
    assert.deepEqual(value, [undefined, 1], `R1 dual pkg CJS output uses require condition minify=${minify}`);
  }

  // c) Node with synthetic `window`/`document` globals must NOT falsely trigger `browser` condition
  {
    const { value } = await runBundled({
      'node_modules/base-r1-dom/package.json': '{"name":"base-r1-dom","type":"module","exports":{"./node":"./node.mjs","./browser":"./browser.mjs"}}\n',
      'node_modules/base-r1-dom/node.mjs': 'export const x = 22;\n',
      'node_modules/base-r1-dom/browser.mjs': 'export const x = 11;\n',
      'node_modules/pkg-r1-dom-a/package.json': '{"name":"pkg-r1-dom-a","type":"module","exports":{".":{"node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-r1-dom-a/node.mjs': 'export * from "base-r1-dom/node";\n',
      'node_modules/pkg-r1-dom-b/package.json': '{"name":"pkg-r1-dom-b","type":"module","exports":{".":{"browser":"./browser.mjs","node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-r1-dom-b/node.mjs': 'export * from "base-r1-dom/node";\n',
      'node_modules/pkg-r1-dom-b/browser.mjs': 'export * from "base-r1-dom/browser";\n',
      'setup-dom.mjs': 'globalThis.window = {}; globalThis.document = {};\n',
      'bridge.mjs': 'export * from "pkg-r1-dom-a";\nexport * from "pkg-r1-dom-b";\n',
      'entry.mjs': 'import "./setup-dom.mjs";\nimport * as ns from "./bridge.mjs";\nexport function run() { const r = ["x" in ns, ns.x]; delete globalThis.window; delete globalThis.document; return r; }\n',
    }, { format: 'esm', splitting: false, minify: false }, { external: ['pkg-r1-dom-a', 'pkg-r1-dom-b'] });
    assert.deepEqual(value, [true, 22], 'R1 Node with window/document does not falsely activate browser condition');
  }

  // R2 review fixes:
  // a) External CJS re-export of initially-missing property stays undefined even after bump() adds it
  for (const minify of [false, true]) {
    const { value } = await runBundled({
      'node_modules/pkg-r2-miss/package.json': '{"name":"pkg-r2-miss","main":"./i.cjs"}\n',
      'node_modules/pkg-r2-miss/i.cjs': 'if (false) exports.x = 1;\nexports.bump = () => { exports.x = 2; };\n',
      'bridge.mjs': 'export { x, bump } from "pkg-r2-miss";\n',
      'entry.mjs': 'import { x, bump } from "./bridge.mjs";\nexport function run() { bump(); return x; }\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r2-miss'] });
    assert.equal(value, undefined, `R2 external CJS re-export missing prop stays undefined minify=${minify}`);
  }

  // b) Internal CJS `module['exports'] = { z: 1 }` exposes `ns.z` and includes 'z' in `Object.keys(ns)`
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'm.cjs': 'module["exports"] = { z: 1 };\n',
      'entry.mjs': 'import * as ns from "./m.cjs";\nexport function run() { return [ns.z, Object.keys(ns).includes("z")]; }\n',
    }, cfg);
    assert.deepEqual(value, [1, true], `R2 internal CJS bracket module["exports"] ${JSON.stringify(cfg)}`);
  }

  // c) Node 24 `module-sync` condition is active by default, so diverging `module-sync` vs `default` conflicts
  {
    const { value } = await runBundled({
      'node_modules/base-r2-ms/package.json': '{"name":"base-r2-ms","type":"module","exports":{"./def":"./def.mjs","./sync":"./sync.mjs"}}\n',
      'node_modules/base-r2-ms/def.mjs': 'export const x = 1;\n',
      'node_modules/base-r2-ms/sync.mjs': 'export const x = 2;\n',
      'node_modules/pkg-r2-ms-a/package.json': '{"name":"pkg-r2-ms-a","type":"module","exports":{".":{"default":"./def.mjs"}}}\n',
      'node_modules/pkg-r2-ms-a/def.mjs': 'export * from "base-r2-ms/def";\n',
      'node_modules/pkg-r2-ms-b/package.json': '{"name":"pkg-r2-ms-b","type":"module","exports":{".":{"module-sync":"./sync.mjs","default":"./def.mjs"}}}\n',
      'node_modules/pkg-r2-ms-b/def.mjs': 'export * from "base-r2-ms/def";\n',
      'node_modules/pkg-r2-ms-b/sync.mjs': 'export * from "base-r2-ms/sync";\n',
      'bridge.mjs': 'export * from "pkg-r2-ms-a";\nexport * from "pkg-r2-ms-b";\n',
      'entry.mjs': 'import * as ns from "./bridge.mjs";\nexport function run() { return ["x" in ns, ns.x]; }\n',
    }, { format: 'esm', splitting: false, minify: false }, { external: ['pkg-r2-ms-a', 'pkg-r2-ms-b'] });
    assert.deepEqual(value, [false, undefined], 'R2 Node 24 module-sync condition divergence conflicts');
  }

  // R3 review fixes:
  // a) Internal CJS `exports [k] = 2` (spaced bracket) and `const e = exports; e.z = 2` (aliased exports) expose `ns.z`
  for (const [label, src] of [
    ['spaced-bracket', 'exports.n = 1; const k = "z"; exports [k] = 2;\n'],
    ['aliased-exports', 'exports.n = 1; const e = exports; e.z = 2;\n'],
  ]) {
    for (const cfg of SIX_CONFIGS) {
      const { value } = await runBundled({
        'm.cjs': src,
        'entry.mjs': 'import * as ns from "./m.cjs";\nexport function run() { return [ns.n, ns.z, Object.keys(ns).includes("z")]; }\n',
      }, cfg);
      assert.deepEqual(value, [1, 2, true], `R3 internal CJS ${label} ${JSON.stringify(cfg)}`);
    }
  }

  // b) External CJS re-export of missing property must NOT invoke Proxy `has` trap on load
  for (const minify of [false, true]) {
    const { value } = await runBundled({
      'node_modules/pkg-r3-has/package.json': '{"name":"pkg-r3-has","main":"./i.cjs"}\n',
      'node_modules/pkg-r3-has/i.cjs': 'module.exports = new Proxy({ ok: 1 }, { has() { throw new Error("unexpected has trap"); } });\n',
      'bridge.mjs': 'export { x, ok } from "pkg-r3-has";\n',
      'entry.mjs': 'import { x, ok } from "./bridge.mjs";\nexport function run() { return [ok, x]; }\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-has'] });
    assert.deepEqual(value, [1, undefined], `R3 external CJS re-export avoids Proxy has trap minify=${minify}`);
  }

  // R4 review fixes: top-level `this.z = 2` in CJS and sorted key order for static CJS namespace
  for (const cfg of SIX_CONFIGS) {
    const { value: vThis } = await runBundled({
      'm.cjs': 'exports.n = 1; this.z = 2;\n',
      'entry.mjs': 'import * as ns from "./m.cjs";\nexport function run() { return [ns.n, ns.z, Object.keys(ns).includes("z")]; }\n',
    }, cfg);
    assert.deepEqual(vThis, [1, 2, true], `R4 internal CJS top-level this.z ${JSON.stringify(cfg)}`);

    const { value: vOrder } = await runBundled({
      'm.cjs': 'exports.z = 1; exports.a = 2;\n',
      'b.mjs': 'import { get } from "./entry.mjs";\nglobalThis.__r4PreKeys = Object.keys(get());\n',
      'entry.mjs': 'import "./b.mjs";\nimport * as ns from "./m.cjs";\nexport function get() { return ns; }\nexport function run() { const pre = globalThis.__r4PreKeys; delete globalThis.__r4PreKeys; return [pre, Object.keys(ns)]; }\n',
    }, cfg);
    assert.deepEqual(vOrder, [['a', 'default', 'z'], ['a', 'default', 'z']], `R4 static CJS namespace sorted keys ${JSON.stringify(cfg)}`);
  }
});

test('Follow-up 3e2bfe1 8-category fixes (F1, F3, F4, F5, F6)', async () => {
  // F4-a: replaced `module.exports` (plain object & Proxy) must snapshot value at evaluation time, not pick up later mutations
  for (const [label, cjsSrc] of [
    ['plain-replace', 'exports.n = 0; module.exports = { n: 1 }; globalThis.__f4Mut = () => { module.exports.n = 2; };\n'],
    ['proxy-replace', 'exports.n = 0; const o = { n: 1 }; module.exports = new Proxy(o, {}); globalThis.__f4Mut = () => { o.n = 2; };\n'],
  ]) {
    for (const cfg of [...SIX_CONFIGS, { format: 'iife', splitting: false, minify: false }, { format: 'iife', splitting: false, minify: true }]) {
      const { value } = await runBundled({
        'x.cjs': cjsSrc,
        'entry.mjs': 'import * as ns from "./x.cjs";\nglobalThis.__f4Mut();\ndelete globalThis.__f4Mut;\nexport function run() { return [ns.n, Object.hasOwn(ns, "n")]; }\n',
      }, cfg);
      assert.deepEqual(value, [1, true], `F4 ${label} ${JSON.stringify(cfg)}`);
    }
  }

  // F4-b: inert comment/string `"this"` and function export in static CJS keep static frozen pre-eval reflection
  for (const [label, cjsSrc] of [
    ['comment-this', 'exports.n = 1; // this comment is inert\n'],
    ['string-and-fn', 'exports.n = 1; exports.s = "this"; exports.fn = function() { return 1; };\n'],
  ]) {
    for (const cfg of SIX_CONFIGS) {
      const { value } = await runBundled({
        'x.cjs': cjsSrc,
        'b.mjs': 'import { get } from "./entry.mjs"; const n = get(); globalThis.__f4Ext = [Object.isExtensible(n), (() => { try { Object.seal(n); return true; } catch { return false; } })()];\n',
        'entry.mjs': 'import "./b.mjs";\nimport * as n from "./x.cjs";\nexport function get() { return n; }\nexport function run() { const r = globalThis.__f4Ext; delete globalThis.__f4Ext; return [...r, Object.isExtensible(n), n.n]; }\n',
      }, cfg);
      assert.deepEqual(value, [false, true, false, 1], `F4 static reflection ${label} ${JSON.stringify(cfg)}`);
    }
  }

  // F6: named import form of conditional exports convergence + quoted NODE_OPTIONS / --no-addons --conditions=node-addons
  for (const cfg of SIX_CONFIGS) {
    const { value } = await runBundled({
      'node_modules/base-f6n/package.json': '{"name":"base-f6n","type":"module","exports":{"./node":"./node.mjs","./browser":"./browser.mjs"}}\n',
      'node_modules/base-f6n/node.mjs': 'export const x = 22;\n',
      'node_modules/base-f6n/browser.mjs': 'export const x = 11;\n',
      'node_modules/pkg-f6n-a/package.json': '{"name":"pkg-f6n-a","type":"module","exports":{".":{"node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-f6n-a/node.mjs': 'export * from "base-f6n/node";\n',
      'node_modules/pkg-f6n-b/package.json': '{"name":"pkg-f6n-b","type":"module","exports":{".":{"browser":"./browser.mjs","node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-f6n-b/node.mjs': 'export * from "base-f6n/node";\n',
      'node_modules/pkg-f6n-b/browser.mjs': 'export * from "base-f6n/browser";\n',
      'bridge.mjs': 'export * from "pkg-f6n-a";\nexport * from "pkg-f6n-b";\n',
      'entry.mjs': 'import { x } from "./bridge.mjs";\nexport function run() { return x; }\n',
    }, cfg, { external: ['pkg-f6n-a', 'pkg-f6n-b'] });
    assert.equal(value, 22, `F6 named import conditional convergence ${JSON.stringify(cfg)}`);
  }

  // F3: nested class heritage IIFE and ASI after `return\n` before function/class/label
  for (const [label, inner] of [
    ['nested-iife-class', 'class C extends (()=>{class D {} return D})() {} /}/.test("x");'],
    ['return-nl-fn', 'return\nfunction f() {} /}/.test("x");'],
    ['return-nl-class', 'return\nclass C {} /}/.test("x");'],
    ['return-nl-label', 'return\nlbl: {} /}/.test("x");'],
  ]) {
    for (const cfg of SIX_CONFIGS) {
      const { value } = await runBundled({
        'dep.mjs': 'export let count = 7;\nexport const read = () => count;\n',
        'entry.mjs': `import { count, read } from "./dep.mjs";\nexport function run() { let tail, error = null; try { [count, tail = () => { ${inner} }] = [99]; } catch (e) { error = e.name; } return [error, count, read()]; }\n`,
      }, cfg);
      assert.deepEqual(value, ['TypeError', 7, 7], `F3 ${label} ${JSON.stringify(cfg)}`);
    }
  }

  // F1: external CJS namespace imported after cycle in CJS output must exist during cycle (`undefined -> 1`)
  for (const minify of [false, true]) {
    const { value } = await runBundled({
      'node_modules/pkg-f1-ns/package.json': '{"name":"pkg-f1-ns","main":"./i.cjs"}\n',
      'node_modules/pkg-f1-ns/i.cjs': 'exports.n = 1;\n',
      'b.mjs': 'import { get } from "./entry.mjs"; const n = get(); globalThis.__f1Ns = [typeof n === "object" && n !== null, n?.n];\n',
      'entry.mjs': 'import "./b.mjs";\nimport * as n from "pkg-f1-ns";\nexport function get() { return n; }\nexport function run() { const r = globalThis.__f1Ns; delete globalThis.__f1Ns; return [...r, n.n]; }\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-f1-ns'] });
    assert.deepEqual(value, [true, undefined, 1], `F1 external CJS namespace after cycle minify=${minify}`);
  }

  // F5: external CJS public re-export snapshots getter at load time (`1`), and first-throw getter snapshots `undefined`
  for (const minify of [false, true]) {
    const { value: vReexp } = await runBundled({
      'node_modules/pkg-f5-pub/package.json': '{"name":"pkg-f5-pub","main":"./i.cjs"}\n',
      'node_modules/pkg-f5-pub/i.cjs': 'let n = 1; exports.v = 0; const def = Object.defineProperty; def(exports, "v", { enumerable: true, get() { return n; } }); exports.bump = () => { n = 3; };\n',
      'bridge.mjs': 'export { v, bump } from "pkg-f5-pub";\n',
      'entry.mjs': 'import * as m from "./bridge.mjs";\nexport function run() { m.bump(); return m.v; }\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-f5-pub'] });
    assert.equal(vReexp, 1, `F5 public re-export eager getter snapshot minify=${minify}`);

    const { value: vThrowOnce } = await runBundled({
      'node_modules/pkg-f5-thr/package.json': '{"name":"pkg-f5-thr","main":"./i.cjs"}\n',
      'node_modules/pkg-f5-thr/i.cjs': 'let c = 0; exports.v = 0; const def = Object.defineProperty; def(exports, "v", { enumerable: true, get() { if (++c === 1) throw new Error("boom"); return 7; } });\n',
      'entry.mjs': 'import { v } from "pkg-f5-thr";\nexport function run() { return v; }\n',
    }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-f5-thr'] });
    assert.equal(vThrowOnce, undefined, `F5 first-throw getter snapshots undefined minify=${minify}`);
  }

  // Round 1 review fixes:
  // a) External CJS namespace identity across local side-effect import, `module.exports = null`, and cycle `Object.preventExtensions(ns)`
  {
    const { value: vId } = await runBundled({
      'node_modules/pkg-r1-id/package.json': '{"name":"pkg-r1-id","main":"./i.cjs"}\n',
      'node_modules/pkg-r1-id/i.cjs': 'exports.v = 1;\n',
      'side.mjs': 'export const s = 1;\n',
      'entry.mjs': 'import * as a from "pkg-r1-id";\nimport "./side.mjs";\nimport * as b from "pkg-r1-id";\nexport function run() { return [a === b, a.v, b.v]; }\n',
    }, { format: 'cjs', splitting: false, minify: false }, { external: ['pkg-r1-id'] });
    assert.deepEqual(vId, [true, 1, 1], 'R1 external CJS namespace identity across local import');

    const { value: vNull } = await runBundled({
      'node_modules/pkg-r1-null/package.json': '{"name":"pkg-r1-null","main":"./i.cjs"}\n',
      'node_modules/pkg-r1-null/i.cjs': 'module.exports = null;\n',
      'side.mjs': 'export const s = 1;\n',
      'entry.mjs': 'import "./side.mjs";\nimport * as ns from "pkg-r1-null";\nexport function run() { return ["default" in ns, ns.default]; }\n',
    }, { format: 'cjs', splitting: false, minify: false }, { external: ['pkg-r1-null'] });
    assert.deepEqual(vNull, [true, null], 'R1 external CJS module.exports = null');

    const { value: vPrevExt } = await runBundled({
      'node_modules/pkg-r1-pe/package.json': '{"name":"pkg-r1-pe","main":"./i.cjs"}\n',
      'node_modules/pkg-r1-pe/i.cjs': 'exports.n = 7;\n',
      'b.mjs': 'import { get } from "./entry.mjs"; Object.preventExtensions(get());\n',
      'entry.mjs': 'import "./b.mjs";\nimport * as ns from "pkg-r1-pe";\nexport function get() { return ns; }\nexport function run() { return [ns.n, ns.default?.n, Reflect.ownKeys(ns).includes("n")]; }\n',
    }, { format: 'cjs', splitting: false, minify: false }, { external: ['pkg-r1-pe'] });
    assert.deepEqual(vPrevExt, [7, 7, true], 'R2 external CJS cycle Object.preventExtensions keeps static keys & default');

    // R2: duplicate external `export *` (`a, a, b`) keeps `same_keys` indices aligned
    const { value: vDupStar } = await runBundled({
      'node_modules/base-r2d/package.json': '{"name":"base-r2d","type":"module","exports":{"./node":"./node.mjs","./browser":"./browser.mjs"}}\n',
      'node_modules/base-r2d/node.mjs': 'export const x = 22;\n',
      'node_modules/base-r2d/browser.mjs': 'export const x = 11;\n',
      'node_modules/pkg-r2d-a/package.json': '{"name":"pkg-r2d-a","type":"module","exports":{".":{"node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-r2d-a/node.mjs': 'export * from "base-r2d/node";\n',
      'node_modules/pkg-r2d-b/package.json': '{"name":"pkg-r2d-b","type":"module","exports":{".":{"browser":"./browser.mjs","node":"./node.mjs","default":"./node.mjs"}}}\n',
      'node_modules/pkg-r2d-b/node.mjs': 'export * from "base-r2d/node";\n',
      'node_modules/pkg-r2d-b/browser.mjs': 'export * from "base-r2d/browser";\n',
      'bridge.mjs': 'export * from "pkg-r2d-a";\nexport * from "pkg-r2d-a";\nexport * from "pkg-r2d-b";\n',
      'entry.mjs': 'import { x } from "./bridge.mjs";\nexport function run() { return x; }\n',
    }, { format: 'esm', splitting: false, minify: false }, { external: ['pkg-r2d-a', 'pkg-r2d-b'] });
    assert.equal(vDupStar, 22, 'R2 duplicate external export * (a, a, b) keeps same_keys aligned');

    // R2: cross-module external CJS namespace identity (one after local import, one direct)
    const { value: vCrossId } = await runBundled({
      'node_modules/pkg-r2-cid/package.json': '{"name":"pkg-r2-cid","main":"./i.cjs"}\n',
      'node_modules/pkg-r2-cid/i.cjs': 'exports.n = 7;\n',
      'side.mjs': 'export const s = 1;\n',
      'a.mjs': 'import "./side.mjs";\nimport * as ns from "pkg-r2-cid";\nexport const a = ns;\n',
      'b.mjs': 'import * as ns from "pkg-r2-cid";\nexport const b = ns;\n',
      'entry.mjs': 'import { a } from "./a.mjs";\nimport { b } from "./b.mjs";\nexport function run() { return [a === b, a.n, b.n]; }\n',
    }, { format: 'cjs', splitting: false, minify: false }, { external: ['pkg-r2-cid'] });
    assert.deepEqual(vCrossId, [true, 7, 7], 'R2 cross-module external CJS namespace identity');

    const { value: vDelArrow } = await runBundled({
      'm.cjs': 'exports.n = 1; const drop = () => delete exports.n; drop();\n',
      'entry.mjs': 'import * as ns from "./m.cjs";\nexport function run() { return ["n" in ns, Object.keys(ns).includes("n")]; }\n',
    }, { format: 'esm', splitting: false, minify: false });
    assert.deepEqual(vDelArrow, [false, false], 'R1 concise arrow `delete exports.n` stays dynamic');

    // R3: cyclic external CJS namespace identity (`a === b`) across two cyclic modules and across pre-cycle + post-cycle modules
    for (const minify of [false, true]) {
      const { value: vCycId } = await runBundled({
        'node_modules/pkg-r3-id/package.json': '{"name":"pkg-r3-id","main":"./i.cjs"}\n',
        'node_modules/pkg-r3-id/i.cjs': 'exports.n = 7;\n',
        'a.mjs': 'import { bNs } from "./b.mjs";\nimport * as ns from "pkg-r3-id";\nexport const aNs = () => ns;\nexport function getBoth() { return [ns === bNs(), ns.n, bNs().n]; }\n',
        'b.mjs': 'import { aNs } from "./a.mjs";\nimport * as ns from "pkg-r3-id";\nexport const bNs = () => ns;\nexport const preSame = () => aNs() === ns;\n',
        'entry.mjs': 'import { getBoth } from "./a.mjs";\nimport { preSame } from "./b.mjs";\nexport function run() { return [preSame(), ...getBoth()]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-id'] });
      assert.deepEqual(vCycId, [true, true, 7, 7], `R3 cyclic external CJS namespace identity (2 cyclic modules) minify=${minify}`);

      const { value: vMixId } = await runBundled({
        'node_modules/pkg-r3-mix/package.json': '{"name":"pkg-r3-mix","main":"./i.cjs"}\n',
        'node_modules/pkg-r3-mix/i.cjs': 'exports.n = 9;\n',
        'pre.mjs': 'import * as ns from "pkg-r3-mix";\nexport const preNs = ns;\n',
        'peer.mjs': 'import { getPost } from "./entry.mjs";\nglobalThis.__r3Pre = getPost();\n',
        'entry.mjs': 'import { preNs } from "./pre.mjs";\nimport "./peer.mjs";\nimport * as ns from "pkg-r3-mix";\nexport function getPost() { return ns; }\nexport function run() { const p = globalThis.__r3Pre; delete globalThis.__r3Pre; return [p === ns, preNs === ns, preNs.n, ns.n]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-mix'] });
      assert.deepEqual(vMixId, [true, true, 9, 9], `R3 cyclic external CJS namespace identity (pre-cycle + post-cycle) minify=${minify}`);
    }

    // R3: dynamic runtime export in external CJS remains readable via `ns.dyn` and `'dyn' in ns` even after cyclic `Object.preventExtensions(ns)`
    const { value: vDynPe } = await runBundled({
      'node_modules/pkg-r3-dyn/package.json': '{"name":"pkg-r3-dyn","main":"./i.cjs"}\n',
      'node_modules/pkg-r3-dyn/i.cjs': 'const k = "d" + "yn"; exports[k] = 99;\n',
      'b.mjs': 'import { get } from "./entry.mjs"; Object.preventExtensions(get());\n',
      'entry.mjs': 'import "./b.mjs";\nimport * as ns from "pkg-r3-dyn";\nexport function get() { return ns; }\nexport function run() { return [ns.dyn, "dyn" in ns, ns.default?.dyn]; }\n',
    }, { format: 'cjs', splitting: false, minify: false }, { external: ['pkg-r3-dyn'] });
    assert.deepEqual(vDynPe, [99, true, 99], 'R3 dynamic external CJS key readable after cyclic Object.preventExtensions');

    // R4: Reflect.deleteProperty on cyclic preventExtensions external CJS with deleted export + side-effect import before cyclic ns import
    for (const minify of [false, true]) {
      const { value: vDelPe } = await runBundled({
        'node_modules/pkg-r4-del/package.json': '{"name":"pkg-r4-del","main":"./i.cjs"}\n',
        'node_modules/pkg-r4-del/i.cjs': 'exports.n = 1; delete exports.n;\n',
        'b.mjs': 'import { get } from "./entry.mjs"; Object.preventExtensions(get());\n',
        'entry.mjs': 'import "./b.mjs";\nimport * as ns from "pkg-r4-del";\nexport function get() { return ns; }\nexport function run() { return [Reflect.deleteProperty(ns, "n"), Reflect.deleteProperty(ns, "missing"), ns.n]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r4-del'] });
      assert.deepEqual(vDelPe, [false, true, undefined], `R4 cyclic preventExtensions deleteProperty invariant minify=${minify}`);

      const { value: vSideNs } = await runBundled({
        'node_modules/pkg-r4-side/package.json': '{"name":"pkg-r4-side","main":"./i.cjs"}\n',
        'node_modules/pkg-r4-side/i.cjs': 'exports.v = 42;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r4Side = get();\n',
        'entry.mjs': 'import "pkg-r4-side";\nimport "./peer.mjs";\nimport * as ns from "pkg-r4-side";\nexport function get() { return ns; }\nexport function run() { const p = globalThis.__r4Side; delete globalThis.__r4Side; return [p === ns, ns.v]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r4-side'] });
      assert.deepEqual(vSideNs, [true, 42], `R4 side-effect import before cyclic ns import minify=${minify}`);
    }

    // f29ad65 follow-up:
    // 1) F1 regression: two external subpath aliases resolving to the same CJS file share namespace identity (`a === b`)
    for (const minify of [false, true]) {
      const { value: vAliasId } = await runBundled({
        'node_modules/pkg-f1-alias/package.json': '{"name":"pkg-f1-alias","type":"commonjs","exports":{".":"./i.cjs","./alias":"./i.cjs"}}\n',
        'node_modules/pkg-f1-alias/i.cjs': 'exports.n = 1;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__f1Obs = get;\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as a from "pkg-f1-alias";\nimport * as b from "pkg-f1-alias/alias";\nexport function get() { return a; }\nexport function run() { delete globalThis.__f1Obs; return [a === b, a.n, b.n]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-f1-alias', 'pkg-f1-alias/alias'] });
      assert.deepEqual(vAliasId, [true, 1, 1], `F1 external subpath alias namespace identity minify=${minify}`);
    }

    // 2) F1 remaining: static external CJS cyclic reflection (`isExtensible`, `configurable`, `Object.seal`)
    {
      const { value: vExtRefl } = await runBundled({
        'node_modules/pkg-f1-refl/package.json': '{"name":"pkg-f1-refl","main":"./i.cjs"}\n',
        'node_modules/pkg-f1-refl/i.cjs': 'exports.n = 1;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; const x = get(); let sealOk = false; try { Object.seal(x); sealOk = true; } catch (_) {} globalThis.__f1Refl = [Object.isExtensible(x), Object.getOwnPropertyDescriptor(x, "n")?.configurable, sealOk];\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-f1-refl";\nexport function get() { return ns; }\nexport function run() { const pre = globalThis.__f1Refl; delete globalThis.__f1Refl; return [...pre, Object.isExtensible(ns), Object.getOwnPropertyDescriptor(ns, "n")?.configurable, ns.n]; }\n',
      }, { format: 'cjs', splitting: false, minify: false }, { external: ['pkg-f1-refl'] });
      assert.deepEqual(vExtRefl, [false, false, true, false, false, 1], 'F1 static external CJS cyclic reflection matches Node');
    }

    // 3) F4 remaining: `exports.read = () => 1; exports.n = 1;` and unexecuted `if` inside function stay static-only CJS
    for (const cjsBody of [
      'exports.read = () => 1;\nexports.n = 1;\n',
      'exports.read = function(x) { if (x) return 2; return 1; };\nexports.n = 1;\n',
    ]) {
      const { value: vStatOrd } = await runBundled({
        'x.cjs': cjsBody,
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__f4PreExt = Object.isExtensible(get());\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./x.cjs";\nexport function get() { return ns; }\nexport function run() { const pre = globalThis.__f4PreExt; delete globalThis.__f4PreExt; return [pre, Object.isExtensible(ns), ns.n, ns.read()]; }\n',
      }, { format: 'esm', splitting: false, minify: false });
      assert.deepEqual(vStatOrd, [false, false, 1, 1], `F4 static CJS order invariance: ${cjsBody.trim()}`);
    }

    // 4) F4 remaining: dynamic split `await import('./x.cjs')` exposes named exports & `export * as ns` barrel snapshots before post-load mutation
    for (const minify of [false, true]) {
      const { value: vDynDirect } = await runBundled({
        'x.cjs': 'exports.n = 1;\n',
        'entry.mjs': 'export async function run() { const m = await import("./x.cjs"); return [m.n, m.default.n]; }\n',
      }, { format: 'esm', splitting: true, minify });
      assert.deepEqual(vDynDirect, [1, 1], `F4 dynamic split direct CJS import exposes named export minify=${minify}`);

      const { value: vDynBarrel } = await runBundled({
        'x.cjs': 'exports.n = 1; globalThis.__f4Mut = () => { exports.n = 2; };\n',
        'barrel.mjs': 'export * as ns from "./x.cjs";\n',
        'entry.mjs': 'export async function run() { const b = await import("./barrel.mjs"); globalThis.__f4Mut(); delete globalThis.__f4Mut; return [b.ns.n, b.ns.default.n]; }\n',
      }, { format: 'esm', splitting: true, minify });
      assert.deepEqual(vDynBarrel, [1, 2], `F4 dynamic split barrel export * as ns snapshots before mutation minify=${minify}`);
    }

    // 5) F5 remaining: early snapshot across separate imports + external CJS namespace data property snapshot
    for (const minify of [false, true]) {
      const { value: vMultiSnap } = await runBundled({
        'node_modules/pkg-f5-ms/package.json': '{"name":"pkg-f5-ms","main":"./i.cjs"}\n',
        'node_modules/pkg-f5-ms/i.cjs': 'exports.v = 1; exports.bump = () => { exports.v = 3; };\n',
        'peer.mjs': 'import { bump } from "pkg-f5-ms"; bump();\n',
        'entry.mjs': 'import { bump } from "pkg-f5-ms";\nimport "./peer.mjs";\nimport { v } from "pkg-f5-ms";\nexport function run() { return [v, typeof bump]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-f5-ms'] });
      assert.deepEqual(vMultiSnap, [1, 'function'], `F5 multi-import eager snapshot minify=${minify}`);

      const { value: vNsSnap } = await runBundled({
        'node_modules/pkg-f5-ns/package.json': '{"name":"pkg-f5-ns","main":"./i.cjs"}\n',
        'node_modules/pkg-f5-ns/i.cjs': 'exports.n = 1; exports.bump = () => { exports.n = 3; };\n',
        'entry.mjs': 'import * as ns from "pkg-f5-ns";\nexport function run() { ns.bump(); return [ns.n, ns.default.n]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-f5-ns'] });
      assert.deepEqual(vNsSnap, [1, 3], `F5 external CJS namespace data property snapshot minify=${minify}`);

      // R1 review: unimported enumerable getter on external CJS is NOT invoked; `arguments[0]` in external CJS stays dynamic
      const { value: vUnusedGetter } = await runBundled({
        'node_modules/pkg-r1-ug/package.json': '{"name":"pkg-r1-ug","main":"./i.cjs"}\n',
        'node_modules/pkg-r1-ug/i.cjs': 'globalThis.__ugCalls = 0; exports.n = 1; Object.defineProperty(exports, "unused", { enumerable: true, get() { globalThis.__ugCalls++; return 9; } });\n',
        'entry.mjs': 'import { n } from "pkg-r1-ug";\nexport function run() { const c = globalThis.__ugCalls; delete globalThis.__ugCalls; return [n, c]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r1-ug'] });
      assert.deepEqual(vUnusedGetter, [1, 0], `R1 unimported getter not invoked minify=${minify}`);

      const { value: vArgCjs } = await runBundled({
        'node_modules/pkg-r1-arg/package.json': '{"name":"pkg-r1-arg","main":"./i.cjs"}\n',
        'node_modules/pkg-r1-arg/i.cjs': 'exports.n = 1; arguments[0].extra = 2;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r1Arg = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-r1-arg";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r1Arg; return [ns.extra, "extra" in ns, Object.hasOwn(ns, "extra"), Object.keys(ns).includes("extra")]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r1-arg'] });
      assert.deepEqual(vArgCjs, [2, true, true, true], `R1 arguments[0] external CJS stays dynamic minify=${minify}`);

      // R2 review: `(exports.extra) = 2`, newline after `=>` in concise arrow, and unimported getter on namespace import
      const { value: vParenExp } = await runBundled({
        'node_modules/pkg-r2-par/package.json': '{"name":"pkg-r2-par","main":"./i.cjs"}\n',
        'node_modules/pkg-r2-par/i.cjs': 'exports.n = 1; (exports.extra) = 2;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r2Par = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-r2-par";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r2Par; return [ns.extra, "extra" in ns, Object.hasOwn(ns, "extra"), Object.keys(ns).includes("extra")]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r2-par'] });
      assert.deepEqual(vParenExp, [2, true, true, true], `R2 (exports.extra) = 2 stays dynamic minify=${minify}`);

      const { value: vArrowNl } = await runBundled({
        'node_modules/pkg-r2-anl/package.json': '{"name":"pkg-r2-anl","main":"./i.cjs"}\n',
        'node_modules/pkg-r2-anl/i.cjs': 'exports.f = () =>\n  exports.x = 1;\nexports.n = 2;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r2Anl = Object.isExtensible(get());\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-r2-anl";\nexport function get() { return ns; }\nexport function run() { const pre = globalThis.__r2Anl; delete globalThis.__r2Anl; return [pre, ns.n, "x" in ns]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r2-anl'] });
      assert.deepEqual(vArrowNl, [true, 2, false], `R2 newline after => concise arrow stays dynamic minify=${minify}`);

      const { value: vNsGetter } = await runBundled({
        'node_modules/pkg-r2-nsg/package.json': '{"name":"pkg-r2-nsg","main":"./i.cjs"}\n',
        'node_modules/pkg-r2-nsg/i.cjs': 'globalThis.__nsgCalls = 0; exports.n = 1; Object.defineProperty(exports, "unused", { enumerable: true, get() { globalThis.__nsgCalls++; return 9; } });\n',
        'entry.mjs': 'import * as ns from "pkg-r2-nsg";\nexport function run() { const c = globalThis.__nsgCalls; delete globalThis.__nsgCalls; return [ns.n, c]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r2-nsg'] });
      assert.deepEqual(vNsGetter, [1, 0], `R2 external CJS namespace import does not invoke unimported getter minify=${minify}`);

      // R3 review: split CJS `exports["__require_m1"]` & `exports[""]`, Proxy get trap, throwing getter re-throws, multiline arrow continuation, cyclic ns-only eager snapshot
      const { value: vSplitSpecial } = await runBundled({
        'x.cjs': 'exports["__require_m1"] = 11; exports[""] = 22;\n',
        'entry.mjs': 'export async function run() { const m = await import("./x.cjs"); return [m["__require_m1"], m[""]]; }\n',
      }, { format: 'esm', splitting: true, minify });
      assert.deepEqual(vSplitSpecial, [11, 22], `R3 split CJS __require_m1 and empty-string export minify=${minify}`);

      const { value: vProxyGet } = await runBundled({
        'node_modules/pkg-r3-prx/package.json': '{"name":"pkg-r3-prx","main":"./i.cjs"}\n',
        'node_modules/pkg-r3-prx/i.cjs': 'module.exports = new Proxy({ x: 1, bad: 2 }, { get(t, k) { if (k === "bad") throw new Error("unexpected"); return k === "x" ? 7 : t[k]; } });\n',
        'entry.mjs': 'import * as ns from "pkg-r3-prx";\nexport function run() { return ns.x; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-prx'] });
      assert.equal(vProxyGet, 7, `R3/R4 external CJS Proxy get trap honored & unused key not read minify=${minify}`);

      const { value: vOrAssign } = await runBundled({
        'node_modules/pkg-r4-ora/package.json': '{"name":"pkg-r4-ora","main":"./i.cjs"}\n',
        'node_modules/pkg-r4-ora/i.cjs': 'exports.n = 1; exports.x ||= 2;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r4Ora = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-r4-ora";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r4Ora; return [ns.x, "x" in ns, Object.hasOwn(ns, "x"), Object.keys(ns).includes("x")]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r4-ora'] });
      assert.deepEqual(vOrAssign, [2, true, true, true], `R4 exports.x ||= 2 stays dynamic minify=${minify}`);

      const { value: vThrowGet } = await runBundled({
        'node_modules/pkg-r3-thg/package.json': '{"name":"pkg-r3-thg","main":"./i.cjs"}\n',
        'node_modules/pkg-r3-thg/i.cjs': 'Object.defineProperty(exports, "bad", { enumerable: true, get() { throw new Error("boom"); } });\n',
        'entry.mjs': 'import * as ns from "pkg-r3-thg";\nexport function run() { let n = 0; for (let i = 0; i < 2; i++) { try { void ns.bad; } catch (_) { n++; } } return n; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-thg'] });
      assert.equal(vThrowGet, 2, `R3 external CJS throwing getter re-throws on second read minify=${minify}`);

      const { value: vArrowCont } = await runBundled({
        'node_modules/pkg-r3-ac/package.json': '{"name":"pkg-r3-ac","main":"./i.cjs"}\n',
        'node_modules/pkg-r3-ac/i.cjs': 'const o = {}; exports.f = () => o\n.x = exports.x = 1;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r3Ac = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-r3-ac";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r3Ac; return ["x" in ns, Object.keys(ns).includes("x")]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-ac'] });
      assert.deepEqual(vArrowCont, [false, false], `R3 multiline arrow continuation stays dynamic minify=${minify}`);

      const { value: vCycNsEager } = await runBundled({
        'node_modules/pkg-r3-ce/package.json': '{"name":"pkg-r3-ce","main":"./i.cjs"}\n',
        'node_modules/pkg-r3-ce/i.cjs': 'exports.n = 1; globalThis.__r3CeMut = () => { exports.n = 3; };\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r3CeObs = get;\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-r3-ce";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r3CeObs; globalThis.__r3CeMut(); delete globalThis.__r3CeMut; return [ns.n, ns.default.n]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-r3-ce'] });
      assert.deepEqual(vCycNsEager, [1, 3], `R3 cyclic ns-only external CJS snapshots eagerly at require time minify=${minify}`);

      // eb1c1e8 follow-up regressions:
      // Reg #1: unused CJS named import with ownKeys-throwing Proxy + TLA dynamic import target does NOT fire ownKeys on entry load
      const { value: vNoOwnKeys } = await runBundled({
        'p.cjs': 'exports.x = 1; module.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });\n',
        'u.mjs': 'import { x } from "./p.cjs";\nexport const ok = 42;\n',
        'tla.mjs': 'await Promise.resolve();\nexport const t = 1;\n',
        'entry.mjs': 'import { ok } from "./u.mjs";\nexport const load = () => import("./tla.mjs");\nexport function run() { return ok; }\n',
      }, { format: 'esm', splitting: true, minify });
      assert.equal(vNoOwnKeys, 42, `Reg #1 unused CJS Proxy does not throw ownKeys in split TLA graph minify=${minify}`);

      // Reg #4: external CJS namespace getter is invoked on every read (README contract)
      const { value: vNsGetterLive } = await runBundled({
        'node_modules/pkg-eb-gl/package.json': '{"name":"pkg-eb-gl","main":"./i.cjs"}\n',
        'node_modules/pkg-eb-gl/i.cjs': 'let cur = 1; Object.defineProperty(exports, "v", { enumerable: true, get() { return cur; } }); exports.set = (x) => { cur = x; };\n',
        'entry.mjs': 'import * as ns from "pkg-eb-gl";\nexport function run() { const a = ns.v; ns.set(3); const b = ns.v; return [a, b]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-eb-gl'] });
      assert.deepEqual(vNsGetterLive, [1, 3], `Reg #4 external CJS namespace getter called on every read minify=${minify}`);

      // Reg #5: `(exports.n = 1);` and `exports.n = 1; void exports.n;` stay static-only CJS
      for (const body of ['(exports.n = 1);\n', 'exports.n = 1;\nvoid exports.n;\n']) {
        const { value: vStat5 } = await runBundled({
          'x.cjs': body,
          'peer.mjs': 'import { get } from "./entry.mjs"; const o = get(); let sealOk = false; try { Object.seal(o); sealOk = true; } catch (_) {} globalThis.__eb5 = [Object.isExtensible(o), Object.getOwnPropertyDescriptor(o, "n")?.configurable, sealOk];\n',
          'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./x.cjs";\nexport function get() { return ns; }\nexport function run() { const pre = globalThis.__eb5; delete globalThis.__eb5; return [...pre, Object.isExtensible(ns), Object.getOwnPropertyDescriptor(ns, "n")?.configurable, ns.n]; }\n',
        }, { format: 'esm', splitting: false, minify });
        assert.deepEqual(vStat5, [false, false, true, false, false, 1], `Reg #5 static CJS reflection (${body.trim()}) minify=${minify}`);
      }

      // Reg #8 + F4 dynamic split: deleted / non-enumerable CJS keys hidden; getters per-read; computed keys & forwarded module.exports exposed
      const { value: vDynDel } = await runBundled({
        'del.cjs': 'exports.n = 1; delete exports.n;\n',
        'nonenum.cjs': 'exports.n = 1; Object.defineProperty(exports, "n", { enumerable: false });\n',
        'dynkey.cjs': 'const k = "d" + "yn"; exports[k] = 99; let v = 1; Object.defineProperty(exports, "g", { enumerable: true, get() { return v++; } });\n',
        'y.cjs': 'exports.fwd = 77;\n',
        'fwd.cjs': 'module.exports = require("./y.cjs");\n',
        'entry.mjs': 'export async function run() { const a = await import("./del.cjs"); const b = await import("./nonenum.cjs"); const c = await import("./dynkey.cjs"); const d = await import("./fwd.cjs"); return [Object.hasOwn(a, "n"), Object.keys(a).includes("n"), Object.hasOwn(b, "n"), Object.keys(b).includes("n"), c.dyn, c.g, c.g, d.fwd]; }\n',
      }, { format: 'esm', splitting: true, minify });
      assert.deepEqual(vDynDel, [false, false, false, false, 99, 1, 2, 77], `Reg #8 & F4 dynamic split CJS namespace semantics minify=${minify}`);

      // F5 remaining: namespace-only import -> sibling mutation -> named import shares initial data snapshot `[1, 1]`
      const { value: vNsThenNamed } = await runBundled({
        'node_modules/pkg-eb-ntn/package.json': '{"name":"pkg-eb-ntn","main":"./i.cjs"}\n',
        'node_modules/pkg-eb-ntn/i.cjs': 'exports.n = 1; exports.bump = () => { exports.n = 3; };\n',
        'peer.mjs': 'import { bump } from "pkg-eb-ntn"; bump();\n',
        'entry.mjs': 'import * as ns from "pkg-eb-ntn";\nimport "./peer.mjs";\nimport { n } from "pkg-eb-ntn";\nexport function run() { return [n, ns.n]; }\n',
      }, { format: 'cjs', splitting: false, minify }, { external: ['pkg-eb-ntn'] });
      assert.deepEqual(vNsThenNamed, [1, 1], `F5 ns-only import then sibling mutation then named import minify=${minify}`);
    }

    // Reg #2 & Reg #3: conditional exports under runtime `node --conditions=browser` preserve distinct alias modules and extra keys
    {
      const { execFileSync } = await import('node:child_process');
      const runWithBrowserCond = (files, external) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-eb-r23-'));
        try {
          for (const [rel, content] of Object.entries(files)) {
            const fp = path.join(dir, rel);
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            fs.writeFileSync(fp, content);
          }
          const res = bundle({ entry: path.join(dir, 'entry.mjs'), format: 'cjs', external });
          const outFile = path.join(dir, 'out.cjs');
          fs.writeFileSync(outFile, res.chunks[0].code);
          const out = execFileSync(process.execPath, ['--conditions=browser', '-e', `const m = require(${JSON.stringify(outFile)}); console.log(JSON.stringify(m.run()));`], { encoding: 'utf8' }).trim();
          return JSON.parse(out);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      };
      assert.deepEqual(runWithBrowserCond({
        'node_modules/pkg-eb-r2/package.json': '{"name":"pkg-eb-r2","type":"commonjs","exports":{".":"./i.cjs","./alias":{"browser":"./b.cjs","default":"./i.cjs"}}}\n',
        'node_modules/pkg-eb-r2/i.cjs': 'exports.n = 1;\n',
        'node_modules/pkg-eb-r2/b.cjs': 'exports.n = 2;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__ebR2 = get;\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as a from "pkg-eb-r2";\nimport * as b from "pkg-eb-r2/alias";\nexport function get() { return a; }\nexport function run() { delete globalThis.__ebR2; return [a === b, a.n, b.n]; }\n',
      }, ['pkg-eb-r2', 'pkg-eb-r2/alias']), [false, 1, 2], 'Reg #2 conditional alias under --conditions=browser');

      assert.deepEqual(runWithBrowserCond({
        'node_modules/pkg-eb-r3/package.json': '{"name":"pkg-eb-r3","type":"commonjs","exports":{".":{"browser":"./b.cjs","default":"./i.cjs"}}}\n',
        'node_modules/pkg-eb-r3/i.cjs': 'exports.n = 1;\n',
        'node_modules/pkg-eb-r3/b.cjs': 'exports.n = 2; exports.extra = 3;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__ebR3 = get;\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "pkg-eb-r3";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__ebR3; return [ns.n, ns.extra, Object.hasOwn(ns, "extra"), Object.keys(ns).includes("extra")]; }\n',
      }, ['pkg-eb-r3']), [2, 3, true, true], 'Reg #3 conditional exports extra key under --conditions=browser');
    }

    // R1 review (against eb1c1e8): CJS entry self-dynamic-import, explicit CJS entry named export, prefix `++exports.extra` & `(exports.extra) ||= 2`
    for (const minify of [false, true]) {
      const { value: vSelfDyn } = await runBundled({
        'entry.cjs': 'exports.n = 1; exports.run = async () => (await import("./entry.cjs")).n;\n',
      }, { format: 'esm', splitting: true, minify }, { entry: 'entry.cjs' });
      assert.equal(vSelfDyn, 1, `R1 CJS entry self-dynamic-import minify=${minify}`);

      for (const body of [
        '++exports.extra; exports.n = 1;\n',
        '++ /* c */ exports.extra; exports.n = 1;\n',
        'exports.extra /* c */ ++; exports.n = 1;\n',
        'exports.extra **= 2; exports.n = 1;\n',
        '(exports.extra) ||= 2; exports.n = 1;\n',
        '(exports.extra)++; exports.n = 1;\n',
      ]) {
        const { value: vUpd } = await runBundled({
          'd.cjs': body,
          'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r1Upd = get();\n',
          'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./d.cjs";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r1Upd; return ["extra" in ns, Object.keys(ns).includes("extra"), ns.n]; }\n',
        }, { format: 'esm', splitting: false, minify });
        assert.deepEqual(vUpd, [true, true, 1], `R1/R2 update/compound exports (${body.trim()}) stays dynamic minify=${minify}`);
      }

      // R2/R3 review: explicit CJS entry with conditional export, `__cjs_d_m0` free variable, and throwing getter
      const { value: vCjsD } = await runBundled({
        'entry.cjs': 'if (true) exports.n = typeof __cjs_d_m0; exports.bad = 1; Object.defineProperty(exports, "bad", { enumerable: true, get() { throw new Error("boom"); } }); exports.run = () => exports.n;\n',
      }, { format: 'esm', splitting: true, minify }, { entry: 'entry.cjs' });
      assert.equal(vCjsD, 'undefined', `R2/R3 explicit CJS entry conditional export + __cjs_d_m0 + throwing getter minify=${minify}`);

      // R3 review: array destructuring `[exports.extra] = [2]` & deferred default param `function f(a = exports.extra = 1) {}`
      const { value: vArrDestr } = await runBundled({
        'd.cjs': '[exports.extra] = [2]; exports.n = 1;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r3Arr = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./d.cjs";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r3Arr; return [ns.extra, "extra" in ns, Object.keys(ns).includes("extra")]; }\n',
      }, { format: 'esm', splitting: false, minify });
      assert.deepEqual(vArrDestr, [2, true, true], `R3 array destructuring [exports.extra] = [2] stays dynamic minify=${minify}`);

      const { value: vDefParam } = await runBundled({
        'd.cjs': 'function f(a = exports.extra = 1) {} exports.n = 1;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r3Def = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./d.cjs";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r3Def; return ["extra" in ns, Object.keys(ns).includes("extra"), ns.n]; }\n',
      }, { format: 'esm', splitting: false, minify });
      assert.deepEqual(vDefParam, [false, false, 1], `R3 deferred default param stays dynamic minify=${minify}`);

      // R4 review: parenthesized arrow default param `((a = exports.extra = 1) => {})` & `exports.x()` method call mutating `this`
      const { value: vParArrow } = await runBundled({
        'd.cjs': 'const f = ((a = exports.extra = 1) => {}); exports.n = 1;\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r4Pa = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./d.cjs";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r4Pa; return ["extra" in ns, Object.keys(ns).includes("extra"), ns.n]; }\n',
      }, { format: 'esm', splitting: false, minify });
      assert.deepEqual(vParArrow, [false, false, 1], `R4 parenthesized arrow default param stays dynamic minify=${minify}`);

      const { value: vMethMut } = await runBundled({
        'mut.cjs': 'module.exports = function () { this.extra = 2; };\n',
        'd.cjs': 'exports.x = require("./mut.cjs"); exports.x();\n',
        'peer.mjs': 'import { get } from "./entry.mjs"; globalThis.__r4Mm = get();\n',
        'entry.mjs': 'import "./peer.mjs";\nimport * as ns from "./d.cjs";\nexport function get() { return ns; }\nexport function run() { delete globalThis.__r4Mm; return [ns.extra, "extra" in ns, Object.keys(ns).includes("extra")]; }\n',
      }, { format: 'esm', splitting: false, minify });
      assert.deepEqual(vMethMut, [2, true, true], `R4 exports.x() method call stays dynamic minify=${minify}`);
    }
  }
});

