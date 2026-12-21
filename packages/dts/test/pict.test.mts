import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  bundleDeclarations,
  bundleEntries,
  createDtsCache,
  emitProject,
} from '../dist/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pictPath = path.resolve(__dirname, '../verification/pict/dts-bundler.tsv');
const lines = fs.readFileSync(pictPath, 'utf8').trim().split(/\r?\n/);
const headers = lines[0].split('\t');
const rows = lines.slice(1).map(line => {
  const cols = line.split('\t');
  const obj = {};
  headers.forEach((h, i) => { obj[h] = cols[i]; });
  return obj;
});

for (let idx = 0; idx < rows.length; idx++) {
  const row = rows[idx];
  test(`PICT #${idx + 1}: ${row.Mode} | ${row.Source} | ${row.Resolver} | ${row.Cache} | ${row.Option}`, async () => {
    const tmp = row.Source === 'disk' ? fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-pict-')) : null;
    try {
      const cache = row.Cache === 'none' ? undefined : createDtsCache();
      const banner = row.Option === 'banner_footer' ? '// pict-banner' : undefined;
      const footer = row.Option === 'banner_footer' ? '// pict-footer' : undefined;

      const depImport = row.Resolver === 'ts_esm_ext'
        ? './dep.js'
        : row.Resolver === 'tsconfig_paths'
          ? '@dep/mod'
          : row.Resolver === 'external_filter'
            ? './ext'
            : './dep';

      const entryCode = row.Option === 'diagnostic_error'
        ? 'import { missing } from "./does-not-exist";\nexport const x: typeof missing = missing;\n'
        : `import type { Dep } from "${depImport}";\nexport function run(d: Dep): number { return d.n; }\n`;

      const entryBCode = row.Option === 'diagnostic_error'
        ? 'export const b: number = 1;\n'
        : `import type { Dep } from "${depImport}";\nexport const val: Dep = { n: 1 };\n`;

      const depCode = 'export interface Dep { n: number; }\n';

      if (row.Mode === 'emit_project') {
        const srcDir = path.join(tmp, 'src');
        const outDir = path.join(tmp, 'dist');
        fs.mkdirSync(srcDir, { recursive: true });
        fs.writeFileSync(path.join(srcDir, 'dep.ts'), depCode);
        const targetFile = path.join(srcDir, 'entry.ts');
        fs.writeFileSync(targetFile, row.Option === 'diagnostic_error' ? 'export const bad = (() => 1)();\n' : entryCode);

        const runOnce = () => emitProject({
          inputs: [srcDir],
          outDir,
          rootDir: srcDir,
          cache,
          banner,
          footer,
        });

        const r1 = await runOnce();
        if (row.Option === 'diagnostic_error') {
          // Non-annotated expression may fallback or error; either way must not crash.
          assert.ok(Array.isArray(r1.diagnostics));
          return;
        }
        assert.equal(r1.diagnostics.length, 0);
        if (row.Cache === 'warm_hit') {
          const r2 = await runOnce();
          assert.equal(r2.cacheHits, 2);
        } else if (row.Cache === 'warm_invalidated') {
          fs.writeFileSync(targetFile, `${entryCode}export const extra: number = 2;\n`);
          const r2 = await runOnce();
          assert.equal(r2.cacheMisses, 1);
        }
        return;
      }

      let files;
      let entryA;
      let entryB;
      let tsconfig;
      const external = row.Resolver === 'external_filter' ? ['./ext'] : undefined;

      if (row.Source === 'disk') {
        const srcDir = path.join(tmp, 'src');
        fs.mkdirSync(srcDir, { recursive: true });
        fs.writeFileSync(path.join(srcDir, 'dep.ts'), depCode);
        fs.writeFileSync(path.join(srcDir, 'ext.ts'), depCode);
        entryA = path.join(srcDir, 'entryA.ts');
        entryB = path.join(srcDir, 'entryB.ts');
        fs.writeFileSync(entryA, entryCode);
        fs.writeFileSync(entryB, entryBCode);
        if (row.Resolver === 'tsconfig_paths') {
          tsconfig = path.join(tmp, 'tsconfig.json');
          fs.writeFileSync(tsconfig, JSON.stringify({
            compilerOptions: { baseUrl: '.', paths: { '@dep/mod': ['src/dep.ts'] } },
          }));
        }
      } else {
        files = {
          'src/dep.ts': depCode,
          'src/ext.ts': depCode,
          'src/entryA.ts': entryCode,
          'src/entryB.ts': entryBCode,
        };
        entryA = 'src/entryA.ts';
        entryB = 'src/entryB.ts';
      }

      const exec = (overrideFiles) => {
        if (row.Mode === 'single_bundle') {
          return bundleDeclarations({
            entry: entryA,
            files: overrideFiles || files,
            tsconfig,
            external,
            cache,
            banner,
            footer,
          });
        }
        return bundleEntries({
          entries: { a: entryA, b: entryB },
          files: overrideFiles || files,
          tsconfig,
          external,
          cache,
          banner,
          footer,
        });
      };

      const first = await exec();
      if (row.Option === 'diagnostic_error') {
        assert.ok(first.diagnostics.length > 0);
        return;
      }
      assert.equal(first.diagnostics.length, 0);

      const firstCode = row.Mode === 'single_bundle' ? first.code : first.entries.a.code;
      if (banner) assert.ok(firstCode.startsWith('// pict-banner\n'));
      if (footer) assert.ok(firstCode.endsWith('// pict-footer\n'));
      if (row.Resolver === 'external_filter') {
        assert.match(firstCode, /from "\.\/ext"/);
      } else {
        assert.match(firstCode, /interface Dep/);
      }

      if (row.Cache === 'warm_hit') {
        const second = await exec();
        const secondCode = row.Mode === 'single_bundle' ? second.code : second.entries.a.code;
        assert.equal(secondCode, firstCode);
        assert.ok(cache.stats.hits > 0);
      } else if (row.Cache === 'warm_invalidated') {
        const extra = `${entryCode}export const added: boolean = true;\n`;
        if (row.Source === 'disk') {
          fs.writeFileSync(entryA, extra);
          const second = await exec();
          const secondCode = row.Mode === 'single_bundle' ? second.code : second.entries.a.code;
          assert.match(secondCode, /added: boolean/);
        } else {
          const second = await exec({ ...files, 'src/entryA.ts': extra });
          const secondCode = row.Mode === 'single_bundle' ? second.code : second.entries.a.code;
          assert.match(secondCode, /added: boolean/);
        }
      }
    } finally {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
