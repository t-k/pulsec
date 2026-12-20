import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pulsecVite from '../dist/index.mjs';
import pulsecVitest from '../../vitest/dist/index.mjs';
import { transformFile, LoaderFsCache } from '../../node/dist/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pictPath = path.resolve(__dirname, '../verification/pict/integrations.tsv');
const lines = fs.readFileSync(pictPath, 'utf8').trim().split(/\r?\n/);
const headers = lines[0].split('\t');
const rows = lines.slice(1).map(line => {
  const cols = line.split('\t');
  const obj = {};
  headers.forEach((h, i) => { obj[h] = cols[i]; });
  return obj;
});

function makeSource(fileKind, syntax) {
  if (syntax === 'syntax_error') return 'export const = ;\n';
  if (fileKind === 'tsx') return 'export const Comp = ({ x }: { x: number }) => <span>{x}</span>;\n';
  if (fileKind === 'jsx') return 'export const Comp = ({ x }) => <span>{x}</span>;\n';
  if (syntax === 'enum_or_jsx') return 'export enum Kind { A = 1 }\nexport const v: Kind = Kind.A;\n';
  return 'export const v: number = 42;\n';
}

function makeFilePath(baseDir, fileKind) {
  switch (fileKind) {
    case 'ts': return path.join(baseDir, 'mod.ts');
    case 'tsx': return path.join(baseDir, 'mod.tsx');
    case 'mts': return path.join(baseDir, 'mod.mts');
    case 'cts': return path.join(baseDir, 'mod.cts');
    case 'jsx': return path.join(baseDir, 'mod.jsx');
    case 'plain_js': return path.join(baseDir, 'mod.js');
    case 'asset_query': return path.join(baseDir, 'mod.ts?raw');
    case 'node_modules': return path.join(baseDir, 'node_modules/pkg/mod.ts');
    default: throw new Error(`Unknown fileKind: ${fileKind}`);
  }
}

for (let idx = 0; idx < rows.length; idx++) {
  const row = rows[idx];
  test(`PICT #${idx + 1}: ${row.Integration} | ${row.FileKind} | ${row.Syntax} | map=${row.SourceMap} | ${row.Cache}`, () => {
    const useMap = row.SourceMap === 'on';
    const src = makeSource(row.FileKind, row.Syntax);
    const shouldSkip = row.FileKind === 'plain_js' || row.FileKind === 'asset_query' || row.FileKind === 'node_modules';

    if (row.Integration === 'node_loader') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-int-pict-'));
      try {
        const filePath = makeFilePath(tmp, row.FileKind);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, src);
        const cache = new LoaderFsCache();

        if (row.FileKind === 'plain_js') {
          assert.equal(transformFile(filePath, { sourceMap: useMap }, cache), null);
          return;
        }
        if (row.FileKind === 'node_modules') {
          // transformFile compiles explicit paths; hook-level node_modules skip is verified separately.
          const out = transformFile(filePath, { sourceMap: useMap, format: 'module' }, cache);
          assert.ok(out && out.code.length > 0);
          return;
        }
        if (row.Syntax === 'syntax_error') {
          assert.throws(() => transformFile(filePath, { sourceMap: useMap, format: 'module' }, cache), SyntaxError);
          return;
        }
        const first = transformFile(filePath, { sourceMap: useMap }, cache);
        assert.ok(first && first.code.length > 0);
        if (useMap) assert.match(first.code, /sourceMappingURL=data:application\/json;base64,/);
        if (row.Cache === 'warm_hit') {
          const second = transformFile(filePath, { sourceMap: useMap }, cache);
          assert.equal(second.code, first.code);
          assert.equal(cache.stats.hits, 1);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      return;
    }

    const plugin = row.Integration === 'vite_plugin'
      ? pulsecVite({ sourceMap: useMap })
      : pulsecVitest({ sourceMap: useMap });
    const id = makeFilePath('/virtual', row.FileKind);

    if (shouldSkip) {
      assert.equal(plugin.transform(src, id), null);
      return;
    }
    if (row.Syntax === 'syntax_error') {
      assert.throws(() => plugin.transform(src, id), /\[pulsec\]/);
      return;
    }
    const first = plugin.transform(src, id);
    assert.ok(first && first.code.length > 0);
    if (useMap) {
      assert.ok(first.map && first.map.version === 3);
    } else {
      assert.deepEqual(first.map, { mappings: '' });
    }
    if (row.Cache === 'warm_hit') {
      const second = plugin.transform(src, id);
      assert.equal(second.code, first.code);
      assert.equal(plugin.__pulsecStats.hits, 1);
    }
  });
}
