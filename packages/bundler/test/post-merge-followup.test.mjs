import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../src/index.cjs');

const importFile = (p) => import(pathToFileURL(p).href);

const SIX_CONFIGS = [
  { format: 'esm', splitting: false, minify: false },
  { format: 'esm', splitting: false, minify: true },
  { format: 'esm', splitting: true, minify: false },
  { format: 'esm', splitting: true, minify: true },
  { format: 'cjs', splitting: false, minify: false },
  { format: 'cjs', splitting: false, minify: true },
];

async function runExportedRun(files, cfg, extraOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-pm-'));
  try {
    for (const [rel, src] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, src);
    }
    const outDir = path.join(dir, 'dist');
    fs.mkdirSync(outDir, { recursive: true });
    const res = bundle({
      entry: path.join(dir, 'entry.mjs'),
      cwd: dir,
      outDir,
      format: cfg.format,
      splitting: cfg.splitting,
      minify: cfg.minify,
      treeshake: cfg.treeshake ?? true,
      ...extraOpts,
    });
    for (const ch of res.chunks) {
      const ext = cfg.format === 'cjs' ? '.cjs' : '.mjs';
      const fname = ch.fileName.replace(/\.js$/, ext);
      let code = ch.code;
      if (cfg.format === 'esm' && cfg.splitting) {
        code = code.replace(/(['"])(\.\/[^'"]+)\.js\1/g, '$1$2.mjs$1');
      }
      fs.writeFileSync(path.join(outDir, fname), code);
    }
    const entryChunk = res.chunks.find((c) => c.isEntry) || res.chunks[0];
    const entryExt = cfg.format === 'cjs' ? '.cjs' : '.mjs';
    const entryOut = path.join(outDir, entryChunk.fileName.replace(/\.js$/, entryExt));
    if (cfg.format === 'esm') {
      const mod = await importFile(entryOut);
      return { mod, value: typeof mod.run === 'function' ? await mod.run() : undefined, chunks: res.chunks };
    }
    if (cfg.format === 'cjs') {
      const req = createRequire(entryOut);
      const mod = req(entryOut);
      return { mod, value: typeof mod.run === 'function' ? await mod.run() : undefined, chunks: res.chunks };
    }
    const ctx = vm.createContext({ globalThis: {} });
    ctx.globalThis = ctx;
    vm.runInContext(entryChunk.code, ctx);
    const lib = ctx.Lib;
    return { mod: lib, value: lib && typeof lib.run === 'function' ? await lib.run() : undefined, chunks: res.chunks };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Finding #5: ternary `?` immediately followed by `.5` preserves subsequent division and import references across all 6 configs + IIFE', async () => {
  const files = {
    'dep.mjs': 'export const n = 3;\n',
    'entry.mjs': `
      import { n as divisor } from './dep.mjs';
      export function run() {
        return false?.5:{ valueOf() { return 12 } } / divisor / 2;
      }
    `,
  };
  for (const cfg of [...SIX_CONFIGS, { format: 'iife', splitting: false, minify: false }, { format: 'iife', splitting: false, minify: true }]) {
    const extra = cfg.format === 'iife' ? { globalName: 'Lib' } : {};
    const { value } = await runExportedRun(files, cfg, extra);
    assert.equal(value, 2, JSON.stringify(cfg));
  }
});
