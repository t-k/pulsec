import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pulsecDts from '../dist/vite-plugin.mjs';

test('pulsecDts Vite/Rollup plugin generates bundled .d.ts on closeBundle', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-vite-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/dep.ts'), 'export interface User { id: number; }\n');
    fs.writeFileSync(
      path.join(tmp, 'src/index.ts'),
      'import type { User } from "./dep";\nexport function getUser(): User { return { id: 1 }; }\n',
    );

    const plugin = pulsecDts({ bundle: true });
    assert.equal(plugin.name, 'pulsec:dts');
    assert.equal(plugin.apply, 'build');

    plugin.configResolved({
      root: tmp,
      build: {
        outDir: 'dist',
        lib: { entry: { index: path.join(tmp, 'src/index.ts') } },
      },
    });
    await plugin.closeBundle();

    const emitted = fs.readFileSync(path.join(tmp, 'dist/index.d.ts'), 'utf8');
    assert.match(emitted, /interface User/);
    assert.match(emitted, /export declare function getUser/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Vite resolves virtual files relative to root and prefers them over disk', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'main.ts'), 'export type T = number;');
  const plugin = pulsecDts({ bundle: true, entry: 'main.ts', files: {
    'main.ts': 'export type { T } from "./dep";',
    [path.join(root, 'dep.ts')]: 'export type T = string;',
  } });
  plugin.configResolved({ root });
  await plugin.closeBundle();
  assert.match(fs.readFileSync(path.join(root, 'dist/main.d.ts'), 'utf8'), /type T = string/);
});

test('unbundled disk file uses Vite root without a configured rootDir', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(root, 'main.ts'), 'export type T = 1;');
  const plugin = pulsecDts({ bundle: false, tsconfig: 'tsconfig.json', inputs: 'main.ts' });
  plugin.configResolved({ root });
  await plugin.closeBundle();
  assert.match(fs.readFileSync(path.join(root, 'dist/main.d.ts'), 'utf8'), /type T\s*=\s*1/);
});
