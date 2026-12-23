import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as node from 'node:test';
import { describe, expect, it, test } from '@pulsec/test';
import { formatTitle } from '../dist/each.mjs';

const seen: string[] = [];
const apis = { test, it, describe };
const table = readFileSync(join(import.meta.dirname, 'each.tsv'), 'utf8').trim().split(/\r?\n/).slice(1);

// PICTで作った組み合わせ(each.pict、必須の組み合わせはeach.seed.tsv)
for (const [n, row] of table.entries()) {
  const [api, rows, call, title, body] = row.split('\t');
  const pair = rows === 'array' || rows === 'iterable';
  const cases: any = {
    array: [[1, 'a'], [2, 'b']], iterable: new Set([[1, 'a'], [2, 'b']]), object: [{ n: 1, s: 'a' }, { n: 2, s: 'b' }], scalar: [1, 2],
  }[rows];
  const name = `#${n} ` + { printf: '%s', prop: '$n $s', index: '%# %$', plain: 'fixed' }[title];
  const record = (...args: unknown[]) => {
    const [first] = args;
    const values = pair ? args : rows === 'scalar' ? args : [(first as any).n, (first as any).s];
    assert.equal(args.length, pair ? 2 : 1);
    seen.push(`${n} ${values.join()}`);
  };
  // describeの本体は同期なので、非同期にするのはテストだけ。
  const fn = body === 'async' && api !== 'describe' ? async (...args: unknown[]) => { await null; record(...args); } : record;
  const each = apis[api as keyof typeof apis].each as any;
  const register = rows === 'table'
    ? each`n | s
           ${1} | ${'a'}
           ${2} | ${'b'}`
    : each(cases);
  if (call === 'plain') register(name, fn);
  else if (call === 'optionsFirst') register(name, { timeout: 5000 }, fn);
  else register(name, fn, call === 'timeoutLast' ? 5000 : { timeout: 5000 });
}

node.after(() => {
  const expected = table.flatMap((row, n) => row.split('\t')[1] === 'scalar' ? [`${n} 1`, `${n} 2`] : [`${n} 1,a`, `${n} 2,b`]);
  assert.deepEqual(seen.sort(), expected.sort());
});

test('titles', () => {
  for (const [title, args, expected] of [
    ['add(%i, %i) -> %i', [1, 2, 3], 'add(1, 2) -> 3'],
    ['%s %d %i %f %j', ['a', 1.5, 1.5, 1.5, { a: 1 }], 'a 1.5 1 1.5 {"a":1}'],
    ['%o', [[1]], '[ 1, [length]: 1 ]'],
    ['%O', [{ a: 1 }], '{ a: 1 }'],
    ['100%% %s', ['a'], '100% a'],
    ['row %# / %$', ['a'], 'row 4 / 5'],
    ['%s and %s', ['a'], 'a and %s'],
    // CSSの指定は、引数を使わずに残す。
    ['%c %s', ['a'], '%c a'],
    ['%s %c %s', ['a', 'b'], 'a %c b'],
    ['%s', [], '%s'],
    ['50% of %s', ['a'], '50% of a'],
    ['$a $b.c $b.d.0 $missing', [{ a: 'x', b: { c: 1, d: [true] } }], 'x 1 true $missing'],
    ['$a', [{ a: undefined }], 'undefined'],
    ['$a costs $5', [1], '$a costs $5'],
    ['$a.b', [{ a: null }], '$a.b'],
    ['$a.', [{ a: 1 }], '1.'],
    ['%s', ['$a %s'], '$a %s'],
    ['$a', [{ a: '%s' }], '%s'],
    ['$a', [{ a: { b: 1 } }], '{ b: 1 }'],
    ['$a', [null], '$a'],
    ['$length', ['text'], '$length'],
    ['$a.b.c', [{ a: { b: undefined } }], '$a.b.c'],
    ['$a', [{ a: 1 }, { a: 2 }], '1'],
    ['$a', [{ a: 1 }, 2], '1'],
    ['$a.toString $b.toString', [{ a: null, b: undefined }], '$a.toString $b.toString'],
    // クラスのgetterのような、継承したプロパティも使える。
    ['$size', [new Set([1, 2])], '2'],
  ] as [string, unknown[], string][]) assert.equal(formatTitle(title, args, 4), expected, title);
});

test('each keeps the rest of node:test and leaves it untouched', () => {
  assert.equal('each' in node.test, false);
  assert.equal('each' in node.describe, false);
  assert.equal('each' in test, true);
  assert.equal('skip' in test, true);
  assert.equal('missing' in test, false);
  assert.equal('each' in node.test.skip, false);
  assert.equal('each' in node.describe.only, false);
  assert.equal(test.skip, test.skip);
  assert.equal(test.skip.name, node.test.skip.name);
  assert.equal(test.todo, node.test.todo);
  assert.equal(it.name, node.it.name);
});

test('each rejects what it cannot run', () => {
  assert.throws(() => (test.each as any)(1), TypeError);
  assert.throws(() => (test.each as any)(undefined), TypeError);
  // ほかの例外と取り違えないよう、メッセージまで確かめる。
  for (const cases of [null, {}, 'ab', { 0: 1, length: 1 }]) assert.throws(() => (test.each as any)(cases), /each requires an array/);
  assert.throws(() => (test.each([1]) as any)('no function'), TypeError);
  assert.throws(() => test.each`a | b
    ${1}`, /2 column\(s\) but 1 value/);
  assert.throws(() => test.each`a | | b
    ${1} | ${2} | ${3}`, /name every column/);
  test.each([])('never registered', () => assert.fail());
});

describe('each accepts a single-use iterable', () => {
  // 1度しか回せないものも、行ごとに登録する。
  const names: string[] = [];
  const generated = test.each((function* () { yield 1; yield 2; })());
  generated('generated %i', n => { names.push(String(n)); });
  node.after(() => assert.deepEqual(names, ['1', '2']));
});

test('failures of single rows are reported at the caller', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-each-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'a.test.mjs');
  writeFileSync(file, `import { test, describe, expect } from ${JSON.stringify(import.meta.resolve('@pulsec/test'))};
test.each([[1, 1], [1, 2]])('%i is %i', (a, b) => { expect(a).toBe(b); });
test.each([1, 2])('async %i', async n => { await null; expect(n).toBe(1); });
describe.each([{ n: 'x' }])('suite $n', ({ n }) => { test('inner', () => expect(n).toBe('x')); });
test('plain', () => {});
const slow = () => new Promise(resolve => setTimeout(resolve, 200));
test.each([1])('number timeout %i', slow, 30);
test.each([1])('options timeout %i', { timeout: 30 }, slow);
test.each\`n
  \${1}
\`('table $n', ({ n }) => { expect(n).toBe(1); });
`);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8', env });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^ok \d+ - 1 is 1$/m);
  assert.match(result.stdout, /^not ok \d+ - 1 is 2$/m);
  assert.match(result.stdout, /^ok \d+ - async 1$/m);
  assert.match(result.stdout, /^not ok \d+ - async 2$/m);
  assert.match(result.stdout, /^# Subtest: suite x$/m);
  assert.match(result.stdout, /^ok \d+ - table 1$/m);
  assert.match(result.stdout, /^not ok \d+ - number timeout 1$/m);
  assert.match(result.stdout, /^not ok \d+ - options timeout 1$/m);
  assert.equal(result.stdout.match(/test timed out after 30ms/g)?.length, 2);
  assert.match(result.stdout, /^# pass 5$/m);
});

test('skip and only take each as well', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-each-variants-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = (body: string, ...flags: string[]) => {
    const file = join(cwd, 'a.test.mjs');
    writeFileSync(file, `import { test, it, describe } from ${JSON.stringify(import.meta.resolve('@pulsec/test'))};\n${body}`);
    return spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...flags, file], { encoding: 'utf8', env });
  };
  const skipped = run(`const fail = () => { throw new Error('ran'); };
test.skip.each([1, 2])('test %i', fail);
it.skip.each([[1, 2]])('it %i %i', fail);
describe.skip.each([{ n: 1 }])('suite $n', fail);
test('runs', () => {});
`);
  assert.equal(skipped.status, 0, skipped.stdout);
  for (const name of ['test 1', 'test 2', 'it 1 2', 'suite 1']) assert.match(skipped.stdout, new RegExp(`^ok \\d+ - ${name} # SKIP`, 'm'));
  const only = run(`const fail = () => { throw new Error('ran'); };
test.only.each([1, 2])('test %i', n => { console.log('ran test ' + n); });
it.only.each([3])('it %i', n => { console.log('ran it ' + n); });
describe.only.each([4])('suite %i', n => { it('inner', () => { console.log('ran suite ' + n); }); });
test('left out', fail);
`, '--test-only');
  assert.equal(only.status, 0, only.stdout);
  for (const name of ['test 1', 'test 2', 'it 3', 'suite 4']) assert.match(only.stdout, new RegExp(`ran ${name}`));
});

test('toBeTypeOf', () => {
  for (const [value, type] of [
    [1n, 'bigint'], [true, 'boolean'], [() => {}, 'function'], [1, 'number'], [null, 'object'], [[], 'object'],
    ['', 'string'], [Symbol(), 'symbol'], [undefined, 'undefined'],
  ] as const) {
    expect(value).toBeTypeOf(type);
    assert.throws(() => expect(value).not.toBeTypeOf(type), /not toBeTypeOf/);
    const other = type === 'number' ? 'string' : 'number';
    expect(value).not.toBeTypeOf(other);
    assert.throws(() => expect(value).toBeTypeOf(other), { name: 'AssertionError' });
  }
  // 綴りの誤りを、notで見逃さない。
  assert.throws(() => expect(1).not.toBeTypeOf('nubmer' as any), TypeError);
  assert.throws(() => (expect(1) as any).toBeTypeOf(), TypeError);
});

test('toBeTypeOf follows promises', async () => {
  await expect(Promise.resolve(1)).resolves.toBeTypeOf('number');
  await expect(Promise.reject('x')).rejects.not.toBeTypeOf('number');
});

test('expect.unreachable always throws an AssertionError', () => {
  assert.throws(() => expect.unreachable(), { name: 'AssertionError', message: 'expected not to be reached' });
  assert.throws(() => expect.unreachable('branch'), { name: 'AssertionError', message: 'expected "branch" not to be reached' });
});
