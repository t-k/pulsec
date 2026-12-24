import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pulsecVite from '../dist/index.mjs';
import pulsecVitest from '../../vitest/dist/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pictPath = path.resolve(__dirname, '../verification/pict/vite-tsconfig.tsv');
const lines = fs.readFileSync(pictPath, 'utf8').trim().split(/\r?\n/);
const headers = lines[0].split('\t');
const rows = lines.slice(1).map(line => {
  const cols = line.split('\t');
  const obj = {};
  headers.forEach((h, i) => { obj[h] = cols[i]; });
  return obj;
});

function tsconfigFor(mode) {
  switch (mode) {
    case 'default': return {};
    case 'nest_decorators': return { compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true } };
    case 'jsx_preserve': return { compilerOptions: { jsx: 'preserve' } };
    case 'solid_js': return { compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' } };
    case 'preact': return { compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' } };
    case 'custom_factory': return { compilerOptions: { jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'Fragment' } };
    case 'legacy_class_fields': return { compilerOptions: { useDefineForClassFields: false } };
    case 'target_es5': return { compilerOptions: { target: 'es5' } };
    case 'disabled': return { compilerOptions: { target: 'es5', jsxImportSource: 'preact' } };
    default: throw new Error(`Unknown TsconfigMode: ${mode}`);
  }
}

function sourceAndId(dir, fileKind) {
  switch (fileKind) {
    case 'ts_plain':
      return { id: path.join(dir, 'mod.ts'), code: 'export const v: number = 42;\n' };
    case 'ts_class':
      return {
        id: path.join(dir, 'svc.ts'),
        code: 'function Dec(): ClassDecorator { return () => {}; }\nclass Dep {}\n@Dec()\nexport class Svc { x = 1; constructor(public dep: Dep) {} }\n',
      };
    case 'tsx':
      return { id: path.join(dir, 'Comp.tsx'), code: 'export const Comp = (p: { n: number }) => <div>{p.n}</div>;\n' };
    case 'vue_script_ts':
      return { id: path.join(dir, 'App.vue?vue&type=script&setup=true&lang.ts'), code: 'export const count: number = 1;\n' };
    default:
      throw new Error(`Unknown FileKind: ${fileKind}`);
  }
}

test(`Vite 8 / tsconfig semantic PICT matrix (${rows.length} rows)`, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-tc-pict-'));
  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const dir = path.join(tmp, `case-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfigFor(row.TsconfigMode)));

      const opts = {};
      if (row.TsconfigMode === 'disabled') opts.tsconfig = false;
      if (row.ExplicitJsx !== 'none') opts.jsx = row.ExplicitJsx;

      const plugin = row.Plugin === 'vite' ? pulsecVite(opts) : pulsecVitest(opts);
      const ctx = row.ViteVersion === 'vite8'
        ? { meta: { viteVersion: '8.0.0' } }
        : row.ViteVersion === 'rolldown'
          ? { meta: { rolldownVersion: '1.0.0' } }
          : { meta: { viteVersion: '7.1.0' } };

      const cfg = plugin.config.call(ctx, { root: dir });
      const expectUndefinedConfig =
        row.TsconfigMode === 'target_es5' || row.TsconfigMode === 'legacy_class_fields';
      if (expectUndefinedConfig) {
        assert.equal(cfg, undefined, `row ${i + 1}: expected undefined config`);
      } else if (row.ViteVersion === 'vite8' || row.ViteVersion === 'rolldown') {
        assert.ok(cfg && cfg.oxc && cfg.oxc.exclude instanceof RegExp, `row ${i + 1}: expected oxc.exclude`);
        assert.equal('esbuild' in cfg, false, `row ${i + 1}: must not emit esbuild on Vite 8+`);
      } else {
        assert.ok(cfg && cfg.esbuild && cfg.esbuild.exclude instanceof RegExp, `row ${i + 1}: expected esbuild.exclude`);
        assert.equal('oxc' in cfg, false, `row ${i + 1}: must not emit oxc on Vite 7`);
      }

      const { id, code } = sourceAndId(dir, row.FileKind);
      // A class under a tsconfig without a `target` goes through Vite's own transform inside the hook.
      const out = await plugin.transform(code, id);

      const delegatedByTarget = row.TsconfigMode === 'target_es5';
      const delegatedByClassFields = row.TsconfigMode === 'legacy_class_fields' && row.FileKind === 'ts_class';
      const delegatedByJsx =
        row.FileKind === 'tsx' &&
        row.ExplicitJsx === 'none' &&
        (row.TsconfigMode === 'solid_js' || row.TsconfigMode === 'preact' || row.TsconfigMode === 'custom_factory');

      if (delegatedByTarget || delegatedByClassFields || delegatedByJsx) {
        assert.equal(out, null, `row ${i + 1}: expected delegation (null)`);
      } else {
        assert.ok(out && typeof out.code === 'string' && out.code.length > 0, `row ${i + 1}: expected transform output`);
        if (row.FileKind === 'tsx') {
          const preserved = row.ExplicitJsx === 'preserve' || (row.ExplicitJsx === 'none' && row.TsconfigMode === 'jsx_preserve');
          if (preserved) {
            assert.match(out.code, /<div>\{p\.n\}<\/div>/, `row ${i + 1}: expected JSX preserved`);
          } else {
            assert.match(out.code, /jsx/, `row ${i + 1}: expected automatic JSX runtime`);
          }
        }
        if (row.TsconfigMode === 'nest_decorators' && row.FileKind === 'ts_class') {
          assert.match(out.code, /design:paramtypes/, `row ${i + 1}: expected decorator metadata`);
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
