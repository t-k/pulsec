import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadTsconfig, parseJsonc } from '../dist/index.mjs';

test('parseJsonc strips single-line comments, block comments, and trailing commas', () => {
  const raw = `{
    // line comment
    "compilerOptions": {
      /* block comment */
      "baseUrl": ".",
      "paths": {
        "@/*": ["src/*",], // trailing comma
      },
    },
  }`;
  const parsed = parseJsonc(raw, 'tsconfig.json');
  assert.equal(parsed.compilerOptions.baseUrl, '.');
  assert.deepEqual(parsed.compilerOptions.paths['@/*'], ['src/*']);
});

test('parseJsonc preserves // and /* inside string literals', () => {
  const raw = '{"url": "https://example.com/*test*/", "arr": [1, 2,]}';
  const parsed = parseJsonc(raw, 'tsconfig.json');
  assert.equal(parsed.url, 'https://example.com/*test*/');
  assert.deepEqual(parsed.arr, [1, 2]);
});

test('loadTsconfig resolves extends chain and preserves baseDir for paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-tc-'));
  try {
    const baseDir = path.join(tmp, 'configs');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(
      path.join(baseDir, 'base.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '..',
          paths: { '@shared/*': ['shared/*'] },
          outDir: '../dist',
        },
      }),
    );
    const appConfig = path.join(tmp, 'tsconfig.json');
    fs.writeFileSync(
      appConfig,
      `{
        "extends": "./configs/base.json",
        "compilerOptions": {
          "rootDir": "src",
        },
      }`,
    );

    const resolved = loadTsconfig(appConfig);
    assert.equal(resolved.rootDir, path.join(tmp, 'src'));
    assert.equal(resolved.outDir, path.join(tmp, 'dist'));
    assert.equal(resolved.baseUrl, tmp);
    assert.equal(resolved.pathMatchers.length, 1);
    assert.equal(resolved.pathMatchers[0].pattern, '@shared/*');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadTsconfig detects circular extends and invalid JSON', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-tc-err-'));
  try {
    const a = path.join(tmp, 'a.json');
    const b = path.join(tmp, 'b.json');
    fs.writeFileSync(a, JSON.stringify({ extends: './b.json' }));
    fs.writeFileSync(b, JSON.stringify({ extends: './a.json' }));
    assert.throws(() => loadTsconfig(a), /Circular tsconfig extends/);

    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, '{ invalid json');
    assert.throws(() => loadTsconfig(bad), /Failed to parse tsconfig/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
