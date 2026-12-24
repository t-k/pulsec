// Compares the plugins with Vite alone over the pairwise model `verification/pict/delegation.pict`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import pulsecVite from '../dist/index.mjs';
import pulsecVitest from '../../vitest/dist/index.mjs';
import { CLASS_FIELDS, load, project } from './vite-project.mts';

const CONTENT = {
  class_fields: CLASS_FIELDS,
  type_import: `import { T, value } from './types';\nimport { U } from './missing';\nexport const result: T | U = value;\n`,
  modern_syntax: `const log: string[] = [];\n{ using x: Disposable = { [Symbol.dispose]() { log.push('disposed'); } }; void x; }\nexport const result = log.join();\n`,
  downlevel_syntax: `const o: { a?: { b: number } } = {};\nexport const result = String(o.a?.b ?? 7);\nexport const rest = { ...o };\n`,
  legacy_decorator: `function mark(target: { marked?: string }): void { target.marked = 'marked'; }\n@mark\nclass Target { static marked?: string; }\nexport const result = String(Target.marked);\n`,
};

const pictDir = path.resolve(import.meta.dirname, '../verification/pict');
const [header, ...lines] = fs.readFileSync(path.join(pictDir, 'delegation.tsv'), 'utf8').trim().split(/\r?\n/);
const rows = lines.map(line => Object.fromEntries(line.split('\t').map((value, i) => [header.split('\t')[i], value])));

test(`a module means the same with and without the plugin (${rows.length} PICT rows)`, async (t) => {
  for (const [index, row] of rows.entries()) {
    await t.test(Object.values(row).join(' '), async () => {
      const compilerOptions = {
        ...(row.Target === 'unset' ? {} : { target: row.Target }),
        ...(row.Define === 'unset' ? {} : { useDefineForClassFields: row.Define === 'true' }),
        ...(row.Verbatim === 'unset' ? {} : { verbatimModuleSyntax: true }),
        ...(row.Content === 'legacy_decorator' ? { experimentalDecorators: true } : {}),
      };
      const source = {
        'mod.ts': CONTENT[row.Content],
        'types.ts': 'export type T = string;\nexport const value = "value";\n',
      };
      const place = { direct: 'app/src', references: 'app/src', outside_root: 'lib', build_dir: 'app/build/gen' }[row.Shape];
      const configs = row.Shape === 'references'
        ? {
            'app/tsconfig.json': { files: [], references: [{ path: './tsconfig.node.json' }, { path: './tsconfig.app.json' }] },
            'app/tsconfig.node.json': { compilerOptions: { target: 'ESNext' }, include: ['vite.config.ts'] },
            'app/tsconfig.app.json': { compilerOptions, include: ['src'] },
          }
        : row.Shape === 'direct'
          ? { 'app/tsconfig.json': { compilerOptions } }
          : { 'app/tsconfig.json': { compilerOptions: { target: 'ESNext' } }, [`${place}/tsconfig.json`]: { compilerOptions } };
      const dir = project(`pict-${index}`, {
        ...configs,
        ...Object.fromEntries(Object.entries(source).map(([file, code]) => [`${place}/${file}`, code])),
      });
      const root = path.join(dir, 'app');
      const entry = path.join(dir, place, 'mod.ts');
      const plugin = (row.Plugin === 'vite' ? pulsecVite : pulsecVitest)(
        row.Builtin === 'disabled' ? { disableBuiltinTransform: true } : {},
      );
      const actual = await load(root, [plugin], entry);
      if (row.Content === 'modern_syntax') {
        // Vite alone does not lower `using` for a Node.js that lacks it.
        assert.equal(actual.result, 'disposed');
      } else {
        assert.deepEqual({ ...actual }, { ...await load(root, [], entry) });
      }
    });
  }
});
