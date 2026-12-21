import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FastModuleResolver, loadTsconfig } from '../dist/index.mjs';

test('FastModuleResolver resolves relative, TS ESM .js->.ts, index.ts, tsconfig paths, and externals', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-res-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src/utils'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'export const x: number = 1;\n');
    fs.writeFileSync(path.join(tmp, 'src/helper.ts'), 'export const h: number = 2;\n');
    fs.writeFileSync(path.join(tmp, 'src/utils/index.ts'), 'export const u: number = 3;\n');
    fs.writeFileSync(path.join(tmp, 'shared/core.ts'), 'export type Core = string;\n');
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@shared/*': ['shared/*'] },
        },
      }),
    );

    const tc = loadTsconfig(path.join(tmp, 'tsconfig.json'));
    const resolver = new FastModuleResolver({
      tsconfig: tc,
      external: ['lodash', /^@ext\//],
    });
    const entry = path.join(tmp, 'src/index.ts');

    const r1 = resolver.resolve(entry, './helper');
    assert.equal(r1.external, false);
    assert.equal(r1.path, path.join(tmp, 'src/helper.ts').replaceAll('\\', '/'));

    const r2 = resolver.resolve(entry, './helper.js');
    assert.equal(r2.external, false);
    assert.equal(r2.path, r1.path);

    const r3 = resolver.resolve(entry, './utils');
    assert.equal(r3.external, false);
    assert.equal(r3.path, path.join(tmp, 'src/utils/index.ts').replaceAll('\\', '/'));

    const r4 = resolver.resolve(entry, '@shared/core');
    assert.equal(r4.external, false);
    assert.equal(r4.path, path.join(tmp, 'shared/core.ts').replaceAll('\\', '/'));

    const r5 = resolver.resolve(entry, 'lodash/fp');
    assert.equal(r5.external, true);
    assert.equal(r5.path, null);

    const r6 = resolver.resolve(entry, '@ext/pkg');
    assert.equal(r6.external, true);
    assert.equal(r6.path, null);

    const r7 = resolver.resolve(entry, './missing');
    assert.equal(r7.external, false);
    assert.equal(r7.path, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
