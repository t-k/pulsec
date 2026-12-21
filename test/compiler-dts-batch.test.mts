import test from 'node:test';
import assert from 'node:assert/strict';
import { emitDeclaration } from '../dist/compiler.mjs';
import { emitDeclarations, emitDeclarationsSync } from '../dist/dts-batch.cjs';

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

  // Custom Uint8Array subclass overriding slice/Symbol.species must NOT bypass async snapshot.
  class AliasingBytes extends Uint8Array {
    static get [Symbol.species]() {
      return class {
        constructor(len) { return new Uint8Array(len); }
      };
    }
    slice() { return this; }
  }
  const sub = new AliasingBytes(Buffer.from('export interface Old { v: number; }\n'));
  const p2 = emitDeclarations([{ file: 'sub.tsx', source: sub }], { concurrency: 2 });
  Buffer.from('export interface New { v: number; }\n').copy(sub);
  const [res2] = await p2;
  assert.equal(res2.diagnostics.length, 0);
  assert.match(res2.code, /interface Old/);
  assert.doesNotMatch(res2.code, /interface New/);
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

test('1-pass syntax verifier soundness: rejects invalid syntax/overloads/exports and handles deep nesting safely', async () => {
  const invalidCases = [
    ['export function f(): number { return 1 + * 2; }\n', 'invalid binary operator sequence'],
    ['export const x: number = 1 === ;\n', 'dangling equality operator'],
    ['function localBad(): void { const x = await 1; }\nexport const ok: number = 1;\n', 'await in non-async local fn'],
    ['export function f(): void { const a = 1 const b = 2 }\n', 'same-line statement concatenation without semicolon'],
    ['export const x: number = 0123;\n', 'legacy octal literal'],
    ['export const x: number = 1_;\n', 'trailing numeric separator'],
    ['export function f(a: ): void;\nexport function f(a: number): void {}\n', 'malformed overload parameter type'],
    ['export { DoesNotExist };\n', 'unbound local export'],
    ['const dup = 1;\nconst dup = 2;\nexport const y: number = 1;\n', 'duplicate top-level const'],
    ['export function f(): void { break; }\n', 'break outside loop/switch'],
    ['export function f(): void { const x; }\n', 'const without initializer'],
    ['export function f(): void { 1 = 2; }\n', 'invalid assignment target (numeric literal)'],
    ['export function f(): void { 1++; }\n', 'invalid postfix update target'],
    ['export function f(): void { ++1; }\n', 'invalid prefix update target'],
    ['if (true) { return; }\nexport const ok: number = 1;\n', 'top-level return inside module if block'],
    ['export { a as x } from "a";\nexport { b as x } from "b";\n', 'duplicate re-export name'],
    ['export const x: number = 1;\nexport { a as x } from "a";\n', 'duplicate export name vs re-export'],
    ['export class X {}\nexport { X };\n', 'duplicate export class vs export clause'],
    ['let x 123;\nexport const y: number = 1;\n', 'uninitialized local let with trailing garbage'],
    ['export function f([...rest, last]: number[]): void {}\n', 'array rest element not last'],
    ['export function f({ ...rest, last }: { last: number }): void {}\n', 'object rest property not last'],
    ['export function f(): void { let x = 1; let x = 2; }\n', 'duplicate block-scoped let'],
    ['export function f(): void { for (const x; ; ) {} }\n', 'const without initializer in C-style for'],
    ['export function f(): RegExp { return /a/gg; }\n', 'duplicate regex flag'],
    ['export function f(): number { return .1__2; }\n', 'consecutive numeric separator in fractional literal'],
    ['export function f(): number { return 1__2; }\n', 'consecutive numeric separator in integer literal'],
    ['export function f(): number { // comment\r return 1 + * 2; }\n', 'bare CR terminates line comment (invalid code after CR)'],
  ];

  for (const [src, label] of invalidCases) {
    const single = emitDeclaration(src, { file: 'bad.ts' });
    const [syncR] = emitDeclarationsSync([{ file: 'bad.ts', source: src }], { concurrency: 2 });
    const [asyncR] = await emitDeclarations([{ file: 'bad.ts', source: Buffer.from(src) }], { concurrency: 2 });
    for (const [route, r] of [['single', single], ['syncBatch', syncR], ['asyncBatch', asyncR]]) {
      assert.equal(r.backend, 'typescript', `${label} (${route}) must not pass native`);
    }
  }

  // Bare CR line-comment terminator with valid code after CR must succeed natively.
  const crValid = emitDeclaration('export function crOk(): number { // comment\r return 1; }\n', { file: 'cr.ts' });
  assert.equal(crValid.backend, 'native');
  assert.equal(crValid.diagnostics.length, 0);

  // Valid counterparts for Sol R2 regressions must succeed natively.
  const validCounterparts = [
    'let x;\nexport const y: number = 1;\n',
    'export class X {}\nexport { X as Y };\n',
    'export function f([first, ...rest]: number[]): void {}\n',
    'export function f(): void { { let x = 1; } { let x = 2; } }\n',
    'export function f(xs: number[]): void { for (const x of xs) {} }\n',
    'export function f(): RegExp { return /a/g; }\n',
    'export function f(): number { return .1_2 + 1_2; }\n',
  ];
  for (const src of validCounterparts) {
    const r = emitDeclaration(src, { file: 'ok.ts' });
    assert.equal(r.backend, 'native', `expected native for valid case: ${src.trim()}`);
    assert.equal(r.diagnostics.length, 0);
  }

  // Nested ambiguous parenthesized expressions must stay bounded by linear step budget (no exponential blowup).
  const nestedAmbig = `export function ambig(a: number): number { return ${'(a = '.repeat(30)}1${')'.repeat(30)}; }\n`;
  const t0 = performance.now();
  const ambigRes = emitDeclaration(nestedAmbig, { file: 'ambig.ts' });
  assert.ok(performance.now() - t0 < 500, 'nested ambiguous parens must not exhibit exponential backtracking');
  assert.equal(ambigRes.diagnostics.length, 0);
  assert.match(ambigRes.code, /export declare function ambig\(a: number\): number;/);

  // Deep nesting beyond DV_MAX_DEPTH (128) must cleanly decline 1-pass and still succeed via fallback.
  const deep = `export function deep(): number { return ${'('.repeat(150)}1${')'.repeat(150)}; }\n`;
  const deepRes = emitDeclaration(deep, { file: 'deep.ts' });
  assert.equal(deepRes.diagnostics.length, 0);
  assert.match(deepRes.code, /export declare function deep\(\): number;/);

  // Valid Vue-style semicolon-less module with `as const`, local enum, overloads, and bound local export.
  const vueStyle = [
    'enum Flags { A = 1, B = 2 }',
    'const MAP = { [Flags.A]: "a" } as const',
    'function helper(x: number): number',
    'function helper(x: number | string): number { return typeof x === "number" ? x : 0 }',
    'export function run(x: number): number { if (x > 0) { return helper(x) } return 0 }',
    'export { run as runAlias }',
  ].join('\n') + '\n';
  const vueRes = emitDeclaration(vueStyle, { file: 'vue.ts' });
  assert.equal(vueRes.backend, 'native');
  assert.equal(vueRes.diagnostics.length, 0);
  assert.match(vueRes.code, /export declare function run\(x: number\): number;/);
});

test('TSFN direct async dispatch & in-place prefix prepend: worker.terminate, async_hooks re-entrancy, and prefix boundaries', async () => {
  const { Worker } = await import('node:worker_threads');

  // 1. Repeated worker.terminate() while emitDeclarations is in-flight must not crash or UAF.
  const workerScript = `
    const { parentPort } = require('node:worker_threads');
    const { emitDeclarations } = require('./dist/dts-batch.cjs');
    const big = 'export function fn(x: number): number { return x + 1; }\\n'.repeat(300);
    const entries = Array.from({ length: 16 }, (_, i) => ({ file: 'w' + i + '.ts', source: big }));
    emitDeclarations(entries, { concurrency: 4 }).catch(() => {});
    parentPort.postMessage('started');
  `;
  for (let round = 0; round < 6; round++) {
    await new Promise((resolve, reject) => {
      const w = new Worker(workerScript, { eval: true });
      w.on('error', reject);
      w.once('message', () => {
        w.terminate().then(() => resolve(), reject);
      });
    });
  }

  // 2. async_hooks.init re-entrancy during first TSFN creation must not double-register cleanup hook or abort.
  const reentrantScript = `
    const async_hooks = require('node:async_hooks');
    const { parentPort } = require('node:worker_threads');
    const { emitDeclarations } = require('./dist/dts-batch.cjs');
    let reentered = false;
    let innerPromise = null;
    const hook = async_hooks.createHook({
      init(_id, type) {
        if (!reentered && type === 'pulsec.dtsBatchAsync') {
          reentered = true;
          innerPromise = emitDeclarations([{ file: 'inner.ts', source: 'export const inner: number = 1;\\n' }]);
        }
      },
    });
    hook.enable();
    const outerPromise = emitDeclarations([{ file: 'outer.ts', source: 'export const outer: string = "ok";\\n' }]);
    Promise.all([outerPromise, innerPromise || Promise.resolve(null)]).then(([o, i]) => {
      hook.disable();
      parentPort.postMessage({ reentered, outer: o[0].code, inner: i ? i[0].code : null });
    });
  `;
  const reRes = await new Promise((resolve, reject) => {
    const w = new Worker(reentrantScript, { eval: true });
    let msg = null;
    w.on('message', (m) => { msg = m; });
    w.on('error', reject);
    w.on('exit', (code) => {
      if (code !== 0) reject(new Error(`reentrant worker exited with ${code}`));
      else resolve(msg);
    });
  });
  assert.equal(reRes.outer, 'export declare const outer: string;\n');
  if (process.platform !== 'win32') {
    assert.equal(reRes.reentered, true, 'expected async_hooks.init re-entrancy on POSIX TSFN path');
    assert.equal(reRes.inner, 'export declare const inner: number;\n');
  }

  // 3. In-place prefix prepend boundaries (511B, 512B, >512B heap prefix, plus kept local declarations).
  for (const importCount of [1, 10, 20]) {
    const imports = Array.from({ length: importCount }, (_, i) => `import type { T${i} } from './m${i}';`).join('\n');
    const retType = Array.from({ length: importCount }, (_, i) => `T${i}`).join(' | ');
    const src = `${imports}\ntype LocalAlias = ${retType};\nexport function f(): LocalAlias { return null as any; }\n`;
    const r = emitDeclaration(src, { file: `prefix_${importCount}.ts` });
    assert.equal(r.backend, 'native');
    assert.equal(r.diagnostics.length, 0);
    assert.match(r.code, /import type \{ T0 \} from '\.\/m0';/);
    assert.match(r.code, /type LocalAlias = /);
    assert.match(r.code, /export declare function f\(\): LocalAlias;\nexport \{\};\n$/);
  }

  // 4. Astra Must Fix #1: U+2028 in Buffer must not be misclassified as ASCII or drop declarations or mask invalid UTF-8.
  const u2028Buf = Buffer.from('export const a: number = 1; //\u2028export const b: number = 2;\n', 'utf8');
  const u2028Single = emitDeclaration(u2028Buf, { file: 'u2028.ts' });
  const [u2028Sync] = emitDeclarationsSync([{ file: 'u2028.ts', source: u2028Buf }]);
  const [u2028Async] = await emitDeclarations([{ file: 'u2028.ts', source: u2028Buf }]);
  assert.equal(u2028Sync.code, u2028Single.code);
  assert.equal(u2028Async.code, u2028Single.code);
  assert.match(u2028Sync.code, /export declare const b: number;/);

  const u2028BadUtf8 = Buffer.concat([u2028Buf, Buffer.from([0xff, 0xfe])]);
  const [badSync] = emitDeclarationsSync([{ file: 'bad.ts', source: u2028BadUtf8 }]);
  const [badAsync] = await emitDeclarations([{ file: 'bad.ts', source: u2028BadUtf8 }]);
  assert.equal(badSync.diagnostics[0]?.code, 'INVALID_ENCODING');
  assert.equal(badAsync.diagnostics[0]?.code, 'INVALID_ENCODING');

  // 5. Astra Must Fix #2 & Sol Must Fix #1/#3/#4/#5: reserved/strict binding names, radix `__`,
  //    SIMD block-comment newline (`throw /*\n...*/`), invalid ambient/class headers, and private method garbage.
  for (const badSrc of [
    'export const return: number = 1;\n',
    'const return = 1;\nexport const ok: number = 1;\n',
    'export const n: number = 0x1__2;\n',
    'export const b: number = 0b1__0;\n',
    'export const o: number = 0o1__7;\n',
    'export class return { private f() {} }\n',
    "declare module 'x' { interface Foo garbage {} }\nexport const ok: number = 1;\n",
    "declare module 'x' { type Foo garbage = string; }\nexport const ok: number = 1;\n",
    'class Foo garbage { [foo]() {} }\nexport const ok: number = 1;\n',
    'declare class Foo garbage { x: number; }\nexport const ok: Foo = null as any;\n',
    'export class C { private f() garbage {} }\n',
    'export class C garbage { private f() {} }\n',
    'class C garbage {}\nexport const ok: number = 1;\n',
    "declare module 'x' { interface X extends A | B {} }\nexport const ok: number = 1;\n",
    'declare class C extends A | B {}\nexport const ok: C = null as any;\n',
    'export class C { private f<T garbage>(): void {} }\n',
  ]) {
    const r = emitDeclaration(badSrc, { file: 'bad_syntax.ts' });
    assert.ok(r.diagnostics.length > 0, `expected diagnostic for invalid syntax: ${badSrc.trim()}`);
  }

  // Strict-mode restricted bindings (`eval`/`arguments`), duplicate params, and `throw /*\n...*/ 1;` must not be accepted natively.
  for (const declinedSrc of [
    'export const eval: number = 1;\n',
    'const arguments = 1;\nexport const ok: number = 1;\n',
    'export function f(): void { throw /*\nabcdefghijklmnopqrs*/ 1; }\n',
    'export class C { get x(): number { return 1; } set x(eval: number) {} }\n',
    'export class C { private f() { const arguments = 1; } }\n',
    'export class C { private f(x: number, x: number) {} }\n',
    'class L { [foo](x: number, x: number) {} }\nexport const ok: number = 1;\n',
  ]) {
    const r = emitDeclaration(declinedSrc, { file: 'declined.ts' });
    assert.notEqual(r.backend, 'native', `must not accept natively: ${declinedSrc.trim()}`);
  }

  // 6. HeavyPrivate fast-path soundness: local ref on final declaration must still be detected and retained.
  const hpWithRef = 'const local_0 = 0;\nexport const pub_0: number = 0;\nexport const pub_ref: typeof local_0 = 0;\n';
  const hpRefSingle = emitDeclaration(hpWithRef, { file: 'hp_ref.ts' });
  const [hpRefBatch] = await emitDeclarations([{ file: 'hp_ref.ts', source: Buffer.from(hpWithRef) }]);
  assert.equal(hpRefBatch.code, hpRefSingle.code);
  assert.equal(hpRefBatch.diagnostics.length, hpRefSingle.diagnostics.length);
  assert.match(hpRefBatch.code, /declare const local_0/);

  // 7. Astra Must Fix #1: >1 MiB valid inputs in async batch must not be dropped to empty output (string & Buffer).
  const over1MiBStr = ' '.repeat(1048576) + 'export const value: number = 1;\n';
  const over1MiBBuf = Buffer.from(over1MiBStr, 'utf8');
  const [overStrSync, overBufSync] = emitDeclarationsSync([
    { file: 'over_str.ts', source: over1MiBStr },
    { file: 'over_buf.ts', source: over1MiBBuf },
  ]);
  const [overStrAsync, overBufAsync] = await emitDeclarations([
    { file: 'over_str.ts', source: over1MiBStr },
    { file: 'over_buf.ts', source: over1MiBBuf },
  ]);
  assert.equal(overStrAsync.code, overStrSync.code);
  assert.equal(overBufAsync.code, overBufSync.code);
  assert.match(overStrAsync.code, /export declare const value: number;/);
  assert.match(overBufAsync.code, /export declare const value: number;/);
});
