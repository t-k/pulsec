import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// Node 24 aborts while decorating some syntax errors thrown by vm.Script. The compiler must report
// them like any other invalid script.
const invalid = [
  'async function f() {\n  await using x = null, [] = null;\n}\n',
  'async function f() {\n  await using x = null, {} = null;\n}\n',
  'function f() {\n  using x = null, [] = null;\n}\n',
];

test('an invalid script is declined without aborting the process', () => {
  const program = `
    import assert from 'node:assert/strict';
    const { compile } = await import('./dist/compiler.mjs');
    for (const source of ${JSON.stringify(invalid)}) {
      for (const file of ['invalid.js', 'invalid.ts', 'invalid.mjs', 'invalid.jsx']) {
        for (const input of [Buffer.from(source), source]) {
          // V8 rejects the declaration, so neither native route may publish the source.
          const result = compile(input, { file });
          assert.ok(result.backend !== 'javascript' && result.backend !== 'pulse', file);
          assert.ok(result.code === null ? result.diagnostics.length > 0 : typeof result.code === 'string', file);
        }
      }
    }
    assert.equal(compile(Buffer.from('const n = 42;'), { file: 'valid.js' }).code, '"use strict";\\nconst n = 42;');
    // Valid scripts containing import/export/await in strings, comments, or property names must succeed natively.
    for (const src of [
      'const x = "export";',
      'const x = "import"; // await',
      'const o = { export: 1, import: 2, await: 3 };',
      '"use strict";\\nconst x = "export";',
    ]) {
      for (const input of [src, Buffer.from(src)]) {
        const res = compile(input, { file: 'a.js' });
        assert.equal(res.backend, 'javascript', src);
        assert.ok(typeof res.code === 'string' && res.code.includes('use strict'), src);
      }
    }
    assert.equal(compile(Buffer.from('with (n) {}'), { file: 'sloppy.js' }).backend, 'typescript');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', program], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr.slice(-2000));
});

test('an invalid script is declined without aborting when only the N-API addons are available', () => {
  const program = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    const dlopen = process.dlopen;
    const isV8Addon = p => /compiler-(?:module|js)\\.node$/.test(p);
    process.dlopen = (mod, filename, ...flags) => {
      if (isV8Addon(filename)) {
        throw Object.assign(new Error('missing V8 addon'), { code: 'ERR_DLOPEN_FAILED' });
      }
      return dlopen(mod, filename, ...flags);
    };
    const exists = fs.existsSync;
    fs.existsSync = p => !isV8Addon(p) && exists(p);
    const { compile } = await import('./dist/compiler.mjs');
    for (const source of ${JSON.stringify(invalid)}) {
      for (const file of ['invalid.js', 'invalid.ts', 'invalid.mjs', 'invalid.jsx']) {
        for (const input of [Buffer.from(source), source]) {
          const result = compile(input, { file });
          assert.ok(result.backend !== 'javascript' && result.backend !== 'pulse', file);
          assert.ok(result.code === null ? result.diagnostics.length > 0 : typeof result.code === 'string', file);
        }
      }
    }
    assert.equal(compile(Buffer.from('const n = 42;'), { file: 'valid.js' }).code, '"use strict";\\nconst n = 42;');
    // Valid scripts containing import/export/await in strings, comments, or property names must succeed natively.
    for (const src of [
      'const x = "export";',
      'const x = "import"; // await',
      'const o = { export: 1, import: 2, await: 3 };',
      '"use strict";\\nconst x = "export";',
    ]) {
      for (const input of [src, Buffer.from(src)]) {
        const res = compile(input, { file: 'a.js' });
        assert.equal(res.backend, 'javascript', src);
        assert.ok(typeof res.code === 'string' && res.code.includes('use strict'), src);
      }
    }
    assert.equal(compile(Buffer.from('with (n) {}'), { file: 'sloppy.js' }).backend, 'typescript');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', program], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr.slice(-2000));
});
