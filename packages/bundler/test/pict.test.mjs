import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundle } from '../dist/index.mjs';

const tsvPath = new URL('../../../verification/pict/bundler.tsv', import.meta.url);
const seedPath = new URL('../../../verification/pict/bundler.seed.tsv', import.meta.url);

function parseTsv(url) {
  const lines = fs.readFileSync(url, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  return lines.slice(1).map(l => {
    const cols = l.split('\t');
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i]; });
    return obj;
  });
}

test('PICT seed rows are all present in bundler.tsv', () => {
  const rows = parseTsv(tsvPath);
  const seeds = parseTsv(seedPath);
  const rowKeys = new Set(rows.map(r => JSON.stringify(r)));
  for (const s of seeds) {
    assert.ok(rowKeys.has(JSON.stringify(s)), `Missing seed row: ${JSON.stringify(s)}`);
  }
});

test('PICT combinatorial matrix executes every configuration accurately', async () => {
  const rows = parseTsv(tsvPath);
  assert.ok(rows.length >= 10);

  for (const row of rows) {
    const format = row.Format;
    const splitting = row.Splitting === 'true';
    const treeshake = row.Treeshake === 'true';
    const minify = row.Minify === 'true';
    const sourceMap = row.SourceMap === 'true';
    const shape = row.GraphShape;

    let files;
    let entries = ['entry.ts'];
    if (shape === 'linear') {
      files = {
        'entry.ts': "import { add } from './math.ts';\nexport const ans: number = add(20, 22);\n",
        'math.ts': 'export const dead = 999;\nexport function add(a: number, b: number): number { return a + b; }\n',
      };
    } else if (shape === 'diamond') {
      files = {
        'entry.ts': "import { l } from './left.ts';\nimport { r } from './right.ts';\nexport const ans: number = l + r;\n",
        'left.ts': "import { base } from './base.ts';\nexport const l: number = base + 1;\n",
        'right.ts': "import { base } from './base.ts';\nexport const r: number = base + 21;\n",
        'base.ts': 'export const base: number = 10;\n',
      };
    } else if (shape === 'cjs_interop') {
      files = {
        'entry.ts': "import cjs from './mod.cjs';\nexport const ans: number = cjs.val;\n",
        'mod.cjs': 'module.exports = { val: 42 };\n',
      };
    } else {
      files = {
        'entry.ts': "export const ans: number = 42;\nexport const load = () => import('./lazy.ts');\n",
        'lazy.ts': 'export const lazyVal: number = 7;\n',
      };
    }

    const res = bundle({
      entries,
      files,
      format,
      splitting,
      treeshake,
      minify,
      sourceMap,
      globalName: format === 'iife' ? 'PictBundle' : undefined,
    });

    assert.ok(res.code.length > 0, `Empty output for ${JSON.stringify(row)}`);
    if (sourceMap) {
      assert.ok(res.map && JSON.parse(res.map).version === 3);
    }

    if (format === 'esm') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-pict-'));
      try {
        for (const ch of res.chunks) {
          fs.writeFileSync(path.join(tmp, ch.fileName), ch.code, 'utf8');
        }
        const mod = await import(`${pathToFileURL(path.join(tmp, res.chunks[0].fileName)).href}?r=${Math.random()}`);
        assert.equal(mod.ans, 42, `ESM mismatch for ${JSON.stringify(row)}`);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    } else if (format === 'cjs') {
      const mod = { exports: {} };
      new Function('exports', 'module', res.code)(mod.exports, mod);
      assert.equal(mod.exports.ans, 42, `CJS mismatch for ${JSON.stringify(row)}`);
    } else {
      const lib = new Function(`${res.code}; return PictBundle;`)();
      assert.equal(lib.ans, 42, `IIFE mismatch for ${JSON.stringify(row)}`);
    }
  }
});
