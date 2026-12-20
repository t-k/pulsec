import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compile, emitDeclaration } = require('../dist/compiler.cjs');

async function evalEsm(code) {
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('core M1/M2/M4: enum member self-references, computed members, and block-scoped enums match runtime semantics', async () => {
  const cases = [
    ['enum E { A = 4, B = A / 2 }\nexport const out = [E.A, E.B];', [4, 2]],
    ['enum E { A = 2, B = A ** 3 }\nexport const out = [E.A, E.B];', [2, 8]],
    ['enum E { A = "x", B = A }\nexport const out = [E.A, E.B];', ['x', 'x']],
    ['const base = 10;\nenum E { First = base, Second = First + 1 }\nexport const out = [E.First, E.Second];', [10, 11]],
    ['export function run() { { enum E { A = 1 } } return typeof E; }\nexport const out = run();', 'undefined'],
  ];

  // Test both small .mts and >8 KiB .ts (fast-strip.c threshold)
  const pad = '// ' + 'x'.repeat(9000) + '\n';
  for (const [src, expected] of cases) {
    for (const [file, text] of [['case.mts', src], ['large.ts', pad + src]]) {
      const res = compile(text, { file });
      assert.deepEqual(res.diagnostics, [], `${file}: ${src}`);
      assert.ok(typeof res.code === 'string');
      const mod = await evalEsm(res.code);
      assert.deepEqual(mod.out, expected, `${file}: ${src}`);
    }
  }
});

test('core M3: repeated sourceMap:true compiles do not leak runs_buf memory', () => {
  const src = Array.from({ length: 20 }, (_, i) => `export const fn${i} = (a: number, b: string): string => \`\${a}:\${b}\`;\n`).join('');
  // Warm up (verify native pulse route is taken, not TS fallback)
  for (let i = 0; i < 100; i++) {
    const r = compile(src + `// w${i}\n`, { file: `warm${i}.mts`, sourceMap: true });
    assert.equal(r.diagnostics.length, 0);
    assert.equal(r.backend, 'pulse');
  }
  const rssBefore = process.memoryUsage().rss;
  for (let i = 0; i < 1500; i++) {
    const r = compile(src + `// ${i}\n`, { file: `m${i}.mts`, sourceMap: true });
    assert.equal(r.diagnostics.length, 0);
    assert.equal(r.backend, 'pulse');
  }
  const rssAfter = process.memoryUsage().rss;
  const deltaMb = (rssAfter - rssBefore) / (1024 * 1024);
  assert.ok(deltaMb < 64, `Expected bounded RSS growth (<64 MiB), got ${deltaMb.toFixed(1)} MiB`);
});

test('core M5/M6: invalid TS/TSX inputs and export as namespace return diagnostics without throwing', () => {
  const r1 = compile('export as namespace Foo; let z;', { file: 'umd.ts' });
  assert.ok(r1.code === null || !r1.code.includes('export as namespace'));

  const r2 = compile('label: type T = 1;', { file: 'lbl.ts', mode: 'strip' });
  assert.equal(r2.code, null);
  assert.ok(r2.diagnostics.length > 0);

  const r3 = compile('<a', { file: 'truncated.tsx' });
  assert.equal(r3.code, null);
  assert.ok(r3.diagnostics.length > 0);

  // Deeply nested type in emitDeclaration should return a diagnostic instead of throwing RangeError
  const deep = 'export const x: ' + 'Array<'.repeat(1500) + 'number' + '>'.repeat(1500) + ' = [];\n';
  const r4 = emitDeclaration(deep, { file: 'deep.ts' });
  assert.ok(r4 && Array.isArray(r4.diagnostics));
});
