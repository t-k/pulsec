import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bundleNative, FORMAT } from '../dist/bundler.mjs';

// TypeScript closes a type argument list at the first `>` of `>=`, `>>=` or `>>>=` and reads the
// rest (`=`, `=>`) as the next token. fast-strip must erase only the type, never that `=`.
const root = new URL('../', import.meta.url);
const rows = readFileSync(new URL('verification/pict/compiler-type-args-closer.tsv', root), 'utf8')
  .trimEnd().split(/\r?\n/).slice(1).map(row => row.split('\t'));
const annotations = { GE: ': X<number>', SHR: ': X<Y<number>>', USHR: ': X<Y<Z<number>>>' };
const templates = {
  Var: (a, eq) => `export const a${a}${eq}1;\n`,
  Let: (a, eq) => `let a${a}${eq}1;\nexport { a };\n`,
  Param: (a, eq) => `export function f(x${a}${eq}1) { return x; }\n`,
  Field: (a, eq) => `export class C { a${a}${eq}1; }\n`,
  ArrowReturn: (a, eq) => `export const f = ()${a}${eq.replace('=', '=>')}1;\n`,
  ArrowReturnParam: (a, eq) => `export const f = (x)${a}${eq.replace('=', '=>')}x;\n`,
};

test('fast-strip keeps the token after a split type-argument closer', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-type-args-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = join(dir, process.platform === 'win32' ? 'probe.exe' : 'probe');
  const built = spawnSync(process.env.CC || (process.platform === 'win32' ? 'clang' : 'cc'), [
    '-std=c11', '-O2', '-I', 'native/compiler', '-I', 'native/runtime',
    'test/fixtures/fast-strip-probe.c', 'native/compiler/fast-strip.c', '-o', probe,
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(built.status, 0, built.error?.message ?? built.stderr);
  const modes = { Module: [], TSX: ['tsx'], TSXMap: ['tsx-map'] };

  for (const [context, closer, spacing, mode] of rows) {
    const annotation = annotations[closer];
    const source = templates[context](annotation, spacing === 'Tight' ? '=' : ' = ');
    const run = spawnSync(probe, [...modes[mode], Buffer.from(source).toString('hex')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    const label = `${context} ${closer} ${spacing} ${mode}`;
    assert.notEqual(run.stdout.trim(), 'declined', label);
    assert.equal(Buffer.from(run.stdout.trim(), 'hex').toString(), source.replace(annotation, ' '.repeat(annotation.length)), label);
  }

  // With a JSX element, small unmapped TSX drops the erased span instead of blanking it; the `=`
  // must survive there too (and in the mapped mode).
  const withJsx = 'export const a: X<number>=1;\nexport const el = <div/>;\n';
  for (const mode of [['tsx'], ['tsx-map']]) {
    const run = spawnSync(probe, [...mode, Buffer.from(withJsx).toString('hex')], { encoding: 'utf8' });
    const out = Buffer.from(run.stdout.trim(), 'hex').toString();
    assert.match(out, /export const a\s*=1;/, `${mode} ${out}`);
  }

  // Comparisons that look like type arguments stay untouched; a type parameter default that
  // ends in `>=` is erased with the whole parameter list.
  const head = 'const a = 1, b = 2, c = 0;\n';
  for (const [source, expected] of [
    [head + 'export const r = a<b>=c;\n', head + 'export const r = a<b>=c;\n'],
    [head + 'export const r = a < b >= c;\n', head + 'export const r = a < b >= c;\n'],
    ['export function f<T extends Array<number>= number[]>(x: T) { return x; }\n',
      'export function f' + ' '.repeat(35) + '(x   ) { return x; }\n'],
  ]) {
    for (const mode of Object.values(modes)) {
      const run = spawnSync(probe, [...mode, Buffer.from(source).toString('hex')], { encoding: 'utf8' });
      assert.equal(Buffer.from(run.stdout.trim(), 'hex').toString(), expected, `${mode} ${source}`);
    }
  }
});

test('bundleNative keeps `=` and `=>` after a type-argument closer', async () => {
  const entry = join(tmpdir(), 'pulsec-type-args-entry.ts');
  const source = [
    'export const list: Array<number>= [1];',
    'export const nested: Array<Array<number>>= [[2]];',
    'export const compare = (x: number): Array<number>=> [x];',
    'export function fallback(x: Map<string, number>= new Map([["k", 3]])) { return x.get("k"); }',
    '',
  ].join('\n');
  const result = bundleNative({
    entries: [entry], format: FORMAT.ESM, flags: 0, vfilePaths: [entry], vfileContents: [source],
  });
  assert.ok(!result.error, result.error);
  const [chunk] = result.chunks;
  const module = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
  assert.deepEqual(module.list, [1]);
  assert.deepEqual(module.nested, [[2]]);
  assert.deepEqual(module.compare(4), [4]);
  assert.equal(module.fallback(), 3);
});
