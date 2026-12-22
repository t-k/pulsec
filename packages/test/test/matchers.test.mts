import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expect, vi } from '@pulsec/test';

function passes(actual: unknown, name: 'toEqual' | 'toStrictEqual' | 'toMatchObject', expected: any): void {
  expect(actual)[name](expected);
  assert.throws(() => expect(actual).not[name](expected), new RegExp(name));
}

function fails(actual: unknown, name: 'toEqual' | 'toStrictEqual' | 'toMatchObject', expected: any): void {
  assert.throws(() => expect(actual)[name](expected), new RegExp(name));
  expect(actual).not[name](expected);
}

test('toEqual ignores undefined properties and toStrictEqual does not', () => {
  for (const [actual, expected] of [
    [{ a: 1, b: undefined }, { a: 1 }],
    [{ a: 1 }, { a: 1, b: undefined }],
    [{ x: [{ a: 1, b: undefined }] }, { x: [{ a: 1 }] }],
    [{ [Symbol.for('s')]: undefined }, {}],
    [[, 1], [undefined, 1]],
    [new Map([['k', { a: undefined }]]), new Map([['k', {}]])],
    [new Set([{ a: undefined }]), new Set([{}])],
  ]) {
    passes(actual, 'toEqual', expected);
    fails(actual, 'toStrictEqual', expected);
  }
  for (const [actual, expected] of [
    [{ a: 1, b: 2 }, { a: 1 }],
    [{ a: 1 }, { a: 1, b: 2 }],
    [{ a: undefined }, { a: null }],
    [[1], [1, undefined]],
    [{ a: 0, b: undefined }, { a: -0 }],
    [new (class A { a = 1; })(), { a: 1, b: undefined }],
    [{ d: new Date(0), u: undefined }, { d: new Date(1) }],
    [{ 0: 1, u: undefined }, [1]],
  ]) fails(actual, 'toEqual', expected);
  passes({ a: NaN, d: new Date(0), r: /x/g, u: undefined }, 'toEqual', { a: NaN, d: new Date(0), r: /x/g });
});

test('cyclic structures terminate', () => {
  const make = (value: number) => {
    const node: { value: number; self?: unknown; extra?: undefined } = { value };
    node.self = node;
    return node;
  };
  const extra = make(1);
  extra.extra = undefined;
  passes(extra, 'toEqual', make(1));
  fails(extra, 'toEqual', make(2));
});

test('toMatchObject compares the named properties only', () => {
  passes({ a: 1, b: { c: 2, d: 3 } }, 'toMatchObject', { b: { c: 2 } });
  passes([{ a: 1, b: 2 }], 'toMatchObject', [{ a: 1 }]);
  passes(new (class A { a = 1; })(), 'toMatchObject', { a: 1 });
  passes({ m: new Map([['k', { x: 1, y: 2 }]]) }, 'toMatchObject', { m: new Map([['k', { x: 1 }]]) });
  passes({ a: undefined }, 'toMatchObject', { a: undefined });
  passes(Object.assign(new Error('boom'), { code: 'E' }), 'toMatchObject', { message: 'boom', code: 'E' });
  fails({}, 'toMatchObject', { a: undefined });
  fails({ a: 1 }, 'toMatchObject', { a: 2 });
  fails([1, 2], 'toMatchObject', [1]);
  fails([1, 2], 'toMatchObject', [2, 1]);
  fails({ a: 5 }, 'toMatchObject', { a: {} });
  for (const [actual, subset] of [[1, {}], [null, {}], [{}, null], [{}, 'x']] as [unknown, any][]) {
    assert.throws(() => expect(actual).toMatchObject(subset), TypeError);
    assert.throws(() => expect(actual).not.toMatchObject(subset), TypeError);
  }
});

test('asymmetric matchers work at any depth', () => {
  const actual = { id: 7, name: 'alice', tags: ['a', 'b'], at: new Date(0), extra: { k: 1, more: 2 } };
  const expected = {
    id: expect.any(Number),
    name: expect.stringMatching('^ali'),
    tags: expect.arrayContaining(['b']),
    at: expect.any(Date),
    extra: expect.objectContaining({ k: expect.anything() }),
  };
  for (const name of ['toEqual', 'toStrictEqual', 'toMatchObject'] as const) passes(actual, name, expected);
  passes(actual, 'toEqual', expect.objectContaining({ name: expect.stringContaining('lic') }));
  fails(actual, 'toEqual', { ...expected, id: expect.any(String) });
  fails({}, 'toEqual', { a: expect.anything() });
  fails({ a: null }, 'toEqual', { a: expect.anything() });
  fails([1], 'toEqual', expect.arrayContaining([2]));
  fails('abc', 'toEqual', expect.stringContaining('z'));
  fails(1, 'toEqual', expect.stringMatching(/1/));
  fails({ a: 1 }, 'toEqual', expect.objectContaining({ b: undefined }));
  for (const [type, value] of [[String, 's'], [Number, 1], [Boolean, false], [BigInt, 1n], [Symbol, Symbol()], [Function, () => 1], [Object, {}], [Array, []]] as [any, unknown][]) {
    passes(value, 'toEqual', expect.any(type));
  }
  const sticky = expect.stringMatching(/a/g);
  passes(['a', 'a'], 'toEqual', [sticky, sticky]);
});

test('matchers inside sets are paired one to one', () => {
  passes(new Set([1, 'a']), 'toEqual', new Set([expect.anything(), expect.any(Number)]));
  fails(new Set(['a', 'b']), 'toEqual', new Set([expect.anything(), expect.any(Number)]));
  fails(new Set([{ x: 1 }, { x: 1, y: undefined }]), 'toEqual', new Set([{ x: 1 }, { x: 2 }]));
});

test('call matchers use toEqual semantics', () => {
  const fn = vi.fn();
  assert.throws(() => expect(fn).toHaveBeenLastCalledWith(), /toHaveBeenLastCalledWith/);
  expect(fn).not.toHaveBeenLastCalledWith();
  fn({ a: 1, b: undefined });
  fn('last', 2);
  expect(fn).toHaveBeenCalledWith({ a: 1 });
  expect(fn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Number));
  expect(fn).not.toHaveBeenLastCalledWith({ a: 1 });
  assert.throws(() => expect(fn).not.toHaveBeenCalledWith(expect.objectContaining({ a: 1 })), /objectContaining/);
  expect(fn).not.toHaveBeenCalledWith('last');
});

test('toBeCloseTo', () => {
  expect(0.1 + 0.2).toBeCloseTo(0.3);
  expect(1.004).toBeCloseTo(1);
  expect(1.006).not.toBeCloseTo(1);
  expect(1.006).toBeCloseTo(1, 1);
  expect(1.4).toBeCloseTo(1, 0);
  expect(Infinity).toBeCloseTo(Infinity);
  expect(-Infinity).not.toBeCloseTo(Infinity);
  expect(NaN).not.toBeCloseTo(NaN);
  assert.throws(() => expect('1').toBeCloseTo(1), TypeError);
  assert.throws(() => expect(1).not.toBeCloseTo('1' as any), TypeError);
});

test('invalid matcher samples are rejected', () => {
  assert.throws(() => expect.any(undefined as any), TypeError);
  assert.throws(() => expect.objectContaining(null as any), TypeError);
  assert.throws(() => expect.arrayContaining('x' as any), TypeError);
  assert.throws(() => expect.stringContaining(1 as any), TypeError);
  assert.throws(() => expect.stringMatching(1 as any), TypeError);
});
