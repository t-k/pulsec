import test from 'node:test';
import assert from 'node:assert/strict';
import { emitDeclaration } from '../src/compiler.mjs';
import { emitDeclarations, emitDeclarationsSync } from '../src/dts-batch.cjs';

test('emitDeclarations / emitDeclarationsSync match single emitDeclaration in exact order across concurrency levels', async () => {
  const entries = [
    { file: 'a.ts', source: 'export const a: number = 1;\n' },
    { file: 'b.ts', source: Buffer.from('export function add(x: number, y: number = 0): number { return x + y; }\n') },
    { file: 'c.ts', source: 'export class Box<T> { constructor(public readonly v: T) {} get(): T { return this.v; } }\n' },
    // Fallback to TypeScript (namespace)
    { file: 'd.ts', source: 'export namespace NS { export const k: string = "v"; }\n' },
    // Diagnostic (missing return type)
    { file: 'e.ts', source: 'export function broken(x: number) { return x; }\n' },
    // Invalid UTF-8 bytes
    { file: 'f.ts', source: new Uint8Array([0x65, 0x78, 0xff, 0xfe]) },
    // Lone surrogate string
    { file: 'g.ts', source: 'export const bad: string = "\ud800";\n' },
    // Non-ASCII UTF-8 string
    { file: 'h.ts', source: Buffer.from('export const jp: string = "日本語🚀";\n') },
  ];

  // Add a SharedArrayBuffer entry
  const sabSrc = Buffer.from('export interface Shared { id: number; }\n');
  const sab = new SharedArrayBuffer(sabSrc.byteLength);
  new Uint8Array(sab).set(sabSrc);
  entries.push({ file: 'i.ts', source: new Uint8Array(sab) });

  const expected = entries.map(e => emitDeclaration(e.source, { file: e.file }));

  for (const concurrency of [1, 2, 4, 8]) {
    const syncRes = emitDeclarationsSync(entries, { concurrency });
    assert.equal(syncRes.length, expected.length);
    assert.deepEqual(syncRes, expected, `sync concurrency=${concurrency}`);

    const asyncRes = await emitDeclarations(entries, { concurrency });
    assert.equal(asyncRes.length, expected.length);
    assert.deepEqual(asyncRes, expected, `async concurrency=${concurrency}`);
  }
});

test('emitDeclarations handles empty, single-item, and large batches safely', async () => {
  assert.deepEqual(emitDeclarationsSync([]), []);
  assert.deepEqual(await emitDeclarations([]), []);

  const single = [{ file: 'one.ts', source: 'export const one: number = 1;\n' }];
  const sRes = await emitDeclarations(single, { concurrency: 4 });
  assert.equal(sRes.length, 1);
  assert.equal(sRes[0].backend, 'native');
  assert.equal(sRes[0].code, 'export declare const one: number;\n');

  const large = Array.from({ length: 200 }, (_, i) => ({
    file: `mod_${i}.ts`,
    source: Buffer.from(
      `import type { T${i} } from "./dep${i}";\n` +
      `const helper${i} = ${i};\n` +
      `export const v${i}: number = ${i};\n` +
      `export function f${i}(x: T${i}): Promise<T${i}> { return Promise.resolve(x); }\n`,
    ),
  }));

  const [r1, r2] = await Promise.all([
    emitDeclarations(large, { concurrency: 4 }),
    emitDeclarations(large, { concurrency: 8 }),
  ]);
  assert.equal(r1.length, 200);
  assert.deepEqual(r1, r2);
  for (let i = 0; i < 200; i++) {
    assert.equal(r1[i].backend, 'native');
    assert.equal(r1[i].diagnostics.length, 0);
    assert.match(r1[i].code, new RegExp(`export declare const v${i}: number;`));
    assert.match(r1[i].code, new RegExp(`import type \\{ T${i} \\} from "\\./dep${i}";`));
  }
});

test('emitDeclarations validates bad arguments', async () => {
  assert.throws(() => emitDeclarationsSync('not-array'), TypeError);
  assert.throws(() => emitDeclarationsSync([{ file: 'a.d.ts', source: '' }]), TypeError);
  assert.throws(() => emitDeclarationsSync([{ file: 'a.ts', source: 123 }]), TypeError);
  assert.throws(() => emitDeclarationsSync([], { concurrency: 0 }), TypeError);
  await assert.rejects(() => emitDeclarations([], { concurrency: -1 }), TypeError);
});

test('emitDeclarations snapshots mutable Buffer inputs at call time (no async TOCTOU)', async () => {
  const buf = Buffer.from('export interface Old { v: number; }\n');
  const promise = emitDeclarations([{ file: 'snap.tsx', source: buf }], { concurrency: 2 });
  // Mutate the caller's Buffer immediately after invoking async emitDeclarations.
  buf.write('export interface New { v: number; }\n');
  const [res] = await promise;
  assert.equal(res.diagnostics.length, 0);
  assert.match(res.code, /interface Old/);
  assert.doesNotMatch(res.code, /interface New/);
});

test('Astra perf review regressions: self-verifier rejects invalid syntax, non-async await, bad defaults/types, TS9014/TS9021, and duplicate classes across all 3 routes', async () => {
  const badCases = [
    ['export const x: number = 1 ! 2;\n', 'invalid standalone ! operator'],
    ['export function f(): number { return await g(); }\n', 'await in non-async function'],
    ['export function f(a: number = ): number { return a; }\n', 'empty default initializer'],
    ['export const x: number | = 1;\n', 'dangling union pipe in type annotation'],
    ['export interface I { [foo()]: number; }\n', 'TS9014 computed property in interface'],
    ['export class C extends foo!.bar {}\n', 'TS9021 non-null assertion in class extends'],
    ['export class C {} export class C {}\n', 'duplicate class declaration'],
  ];

  for (const [src, label] of badCases) {
    const single = emitDeclaration(src, { file: 'bad.ts' });
    const [syncR] = emitDeclarationsSync([{ file: 'bad.ts', source: src }], { concurrency: 2 });
    const [asyncR] = await emitDeclarations([{ file: 'bad.ts', source: Buffer.from(src) }], { concurrency: 2 });

    for (const [route, r] of [['single', single], ['syncBatch', syncR], ['asyncBatch', asyncR]]) {
      assert.equal(r.backend, 'typescript', `${label} (${route}) must not pass native`);
    }
    // Duplicate class and non-async await are semantic (not parse) errors in transpileDeclaration;
    // all syntax/isolatedDeclarations errors must report diagnostics and null code.
    if (label !== 'duplicate class declaration' && label !== 'await in non-async function') {
      assert.ok(single.diagnostics.length > 0, `${label}: expected diagnostics`);
      assert.equal(single.code, null, `${label}: expected null code`);
    }
  }
});

test('Arena extraction & concurrent async/sync batches handle multibyte UTF-8, >256 items, and large files safely', async () => {
  const pad = '// ' + 'x'.repeat(35000) + '\n';
  const mb = 'export const msg: string = "日本語🚀é";\n';
  const entriesA = [
    { file: 'empty.ts', source: '' },
    { file: 'mb.ts', source: mb },
    { file: 'large1.ts', source: pad + 'export function big1(a: number): number { return a + 1; }\n' },
    { file: 'large2.ts', source: pad + pad + 'export function big2(s: string): string { return s; }\n' },
  ];
  // 257 entries to exercise heap-backed stack_vals/offsets/order paths beyond 256.
  const entries257 = Array.from({ length: 257 }, (_, i) => ({
    file: `m${i}.ts`,
    source: i === 100 ? (pad + `export const v${i}: number = ${i};\n`) : `export const v${i}: string = "🚀${i}";\n`,
  }));

  const [resA1, resA2, res257] = await Promise.all([
    emitDeclarations(entriesA, { concurrency: 4 }),
    emitDeclarations(entriesA.slice().reverse(), { concurrency: 4 }),
    emitDeclarations(entries257, { concurrency: 4 }),
  ]);
  const syncA = emitDeclarationsSync(entriesA, { concurrency: 4 });
  const sync257 = emitDeclarationsSync(entries257, { concurrency: 4 });

  for (let i = 0; i < entriesA.length; i++) {
    const ref = emitDeclaration(entriesA[i].source, { file: entriesA[i].file });
    assert.equal(resA1[i].code, ref.code);
    assert.equal(syncA[i].code, ref.code);
    assert.equal(resA2[entriesA.length - 1 - i].code, ref.code);
  }
  assert.equal(res257.length, 257);
  assert.equal(sync257.length, 257);
  for (const idx of [0, 100, 255, 256]) {
    const ref = emitDeclaration(entries257[idx].source, { file: entries257[idx].file });
    assert.equal(res257[idx].code, ref.code);
    assert.equal(sync257[idx].code, ref.code);
  }
});
