import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundle } from '../dist/index.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const pictPath = path.join(repoRoot, 'verification/pict/bundler_resolve.tsv');

const rows = fs
  .readFileSync(pictPath, 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((line) => {
    const [platform, format, pkgFields, exportsCond, moduleKind] = line.split('\t');
    return {
      platform: platform as 'node' | 'browser' | 'neutral',
      format: format as 'esm' | 'cjs',
      pkgFields,
      exportsCond,
      moduleKind,
    };
  });

test(`bundler_resolve PICT matrix (${rows.length} rows)`, async () => {
  for (const [idx, row] of rows.entries()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pulsec-pict-resolve-${idx}-`));
    try {
      const pkgDir = path.join(tmp, 'node_modules', 'demo-pkg');
      fs.mkdirSync(pkgDir, { recursive: true });

      const pkgJson: Record<string, unknown> = { name: 'demo-pkg', version: '1.0.0' };
      if (row.moduleKind === 'json') {
        fs.writeFileSync(path.join(pkgDir, 'data.json'), JSON.stringify({ target: 'json-data' }));
        pkgJson.main = './data.json';
      } else {
        const makeSrc = (tag: string, cjs: boolean) =>
          cjs ? `module.exports = { target: ${JSON.stringify(tag)} };\n` : `export const target = ${JSON.stringify(tag)};\n`;
        const isCjs = row.moduleKind === 'cjs';
        fs.writeFileSync(path.join(pkgDir, 'main.js'), makeSrc('main', isCjs));
        fs.writeFileSync(path.join(pkgDir, 'module.mjs'), makeSrc('module', false));
        fs.writeFileSync(path.join(pkgDir, 'browser.js'), makeSrc('browser', isCjs));
        fs.writeFileSync(path.join(pkgDir, 'node.js'), makeSrc('node', isCjs));
        fs.writeFileSync(path.join(pkgDir, 'import.mjs'), makeSrc('import', false));
        fs.writeFileSync(path.join(pkgDir, 'require.cjs'), makeSrc('require', true));

        if (row.pkgFields === 'main_only') {
          pkgJson.main = './main.js';
        } else if (row.pkgFields === 'main_and_browser') {
          pkgJson.main = './main.js';
          pkgJson.browser = './browser.js';
        } else if (row.pkgFields === 'module_and_browser') {
          pkgJson.main = './main.js';
          pkgJson.module = './module.mjs';
          pkgJson.browser = './browser.js';
        } else if (row.pkgFields === 'exports_cond') {
          if (row.exportsCond === 'node_browser') {
            pkgJson.exports = {
              '.': {
                browser: './browser.js',
                node: './node.js',
                default: './main.js',
              },
            };
          } else {
            pkgJson.exports = {
              '.': {
                import: './import.mjs',
                require: './require.cjs',
                default: './main.js',
              },
            };
          }
        }
      }
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson));

      const entryPath = path.join(tmp, 'entry.mjs');
      const entrySrc =
        row.moduleKind === 'json'
          ? `import d from 'demo-pkg';\nexport const picked = d.target;\n`
          : `import * as d from 'demo-pkg';\nexport const picked = d.target ?? d.default?.target;\n`;
      fs.writeFileSync(entryPath, entrySrc);

      const res = await bundle({
        entry: entryPath,
        format: row.format,
        platform: row.platform,
        write: false,
      });
      assert.ok(res.chunks.length > 0, `row ${idx} produced no chunks`);
      const code = res.chunks[0].code;

      if (row.moduleKind === 'json') {
        assert.match(code, /JSON\.parse\(/, `row ${idx} JSON must use JSON.parse`);
        assert.match(code, /json-data/, `row ${idx} missing JSON value`);
      } else if (row.pkgFields === 'main_and_browser') {
        const expected = row.platform === 'browser' ? 'browser' : 'main';
        assert.match(code, new RegExp(`["']${expected}["']`), `row ${idx} (${JSON.stringify(row)}) expected ${expected}`);
      } else if (row.pkgFields === 'exports_cond' && row.exportsCond === 'node_browser') {
        const expected = row.platform === 'browser' ? 'browser' : row.platform === 'node' ? 'node' : 'main';
        assert.match(code, new RegExp(`["']${expected}["']`), `row ${idx} (${JSON.stringify(row)}) expected ${expected}`);
      } else if (row.pkgFields === 'exports_cond' && row.exportsCond === 'import_require') {
        assert.match(code, /["']import["']/, `row ${idx} ESM import should match import condition`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
