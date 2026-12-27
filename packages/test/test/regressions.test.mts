import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expect, vi } from '@pulsec/test';

const failure = (run: () => void): assert.AssertionError => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof assert.AssertionError, String(error));
    return error;
  }
  return assert.fail('the matcher passed');
};

class Bag {
  #items: unknown[];
  constructor(...items: unknown[]) { this.#items = items; }
  *[Symbol.iterator]() { yield* this.#items; }
}
const form = (value: string) => {
  const data = new FormData();
  data.set('a', value);
  return data;
};

test('iterables with private state are compared by their items', () => {
  const wrappers: ((value: unknown) => unknown)[] = [
    value => value,
    value => ({ nested: [{ value }] }),
    value => new Map([['k', value]]),
    value => new Map([[value, 'v']]),
    value => new Set([value]),
    value => Object.assign(new Error('e'), { value }),
    value => new Error('e', { cause: { value } }),
    value => new AggregateError([value], 'e'),
    value => ({ [Symbol.for('k')]: value }),
    value => new Bag(value),
    value => Object.assign([], { 5: value }),
  ];
  // toMatchObject only looks at the items of an array.
  const named = [(value: unknown) => Object.assign([1, 2], { value }), (value: unknown) => Object.assign([1, , 2], { value })];
  for (const make of [
    (value: string) => new URLSearchParams({ a: value }), (value: string) => new Headers({ a: value }),
    form, (value: string) => new Bag(1, { value }),
  ]) {
    for (const wrap of [...wrappers, ...named]) {
      for (const name of ['toEqual', 'toStrictEqual', 'toMatchObject'] as const) {
        if (name === 'toMatchObject' && named.includes(wrap as typeof named[number])) continue;
        expect(wrap(make('1')))[name](wrap(make('1')));
        expect(wrap(make('1'))).not[name](wrap(make('2')));
        failure(() => expect(wrap(make('1')))[name](wrap(make('2'))));
      }
    }
    const fn = vi.fn();
    fn('/', { headers: make('1') });
    expect(fn).toHaveBeenCalledWith('/', { headers: make('1') });
    expect(fn).not.toHaveBeenCalledWith('/', { headers: make('2') });
    expect(fn).not.toHaveBeenLastCalledWith('/', { headers: make('2') });
  }
});

test('items are compared with the rules of the matcher', () => {
  for (const [actual, expected] of [[new Bag(1), new Bag(1, 2)], [new Bag(1, 2), new Bag(1)], [new Bag(1, 2), new Bag(2, 1)], [new Bag(), new Bag(undefined)]]) {
    expect(actual).not.toEqual(expected);
    expect(actual).not.toMatchObject(expected);
  }
  expect(new Bag({ a: 1, b: undefined })).toEqual(new Bag({ a: 1 }));
  expect(new Bag({ a: 1, b: undefined })).not.toStrictEqual(new Bag({ a: 1 }));
  expect(new Bag({ a: 1, b: 2 })).toMatchObject(new Bag({ a: 1 }));
  expect(new Bag(1)).toEqual(new Bag(expect.any(Number)));
  expect(new Bag(1)).toMatchObject({});
  expect({}).not.toMatchObject(new Bag(1));
  expect(Object.assign(new Bag(1), { x: 1 })).not.toEqual(Object.assign(new Bag(1), { x: 2 }));
  const cyclic = () => {
    const items: unknown[] = [];
    const bag = { items, *[Symbol.iterator]() { yield* items; } };
    items.push(bag);
    return bag;
  };
  const shared = cyclic();
  expect({ shared }).toEqual({ shared });
  // Only equal iterables have to be finite, and the ones left early are closed.
  let closed = 0;
  class Endless {
    #first: number;
    constructor(first: number) { this.#first = first; }
    *[Symbol.iterator]() {
      try { for (let i = this.#first; ; i++) yield i; } finally { closed++; }
    }
  }
  expect(new Endless(0)).not.toEqual(new Endless(1));
  assert.equal(closed, 2);
});

test('spyOn wraps a method that was reassigned after an earlier spy', () => {
  const real = () => 'real';
  const api: { fetch: () => string } = { fetch: () => 'first' };
  const old = vi.spyOn(api, 'fetch');
  assert.equal(vi.spyOn(api, 'fetch'), old);
  api.fetch = real;
  const spy = vi.spyOn(api, 'fetch').mockReturnValue('fake');
  assert.notEqual(spy, old);
  assert.equal(api.fetch, spy);
  assert.equal(api.fetch(), 'fake');
  expect(spy).toHaveBeenCalledTimes(1);
  expect(old).not.toHaveBeenCalled();
  // The detached spy no longer restores anything.
  old.mockRestore();
  assert.equal(api.fetch, spy);
  vi.restoreAllMocks();
  assert.equal(api.fetch, real);
});

test('number and length matchers reject other types, negated or not', () => {
  for (const name of ['toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual'] as const) {
    for (const [actual, expected] of [[undefined, 3], [null, 0], ['10', 9], [new Date(1), 0], [{}, 1], [1, undefined], [1, '0'], [1n, null]] as [unknown, any][]) {
      assert.throws(() => expect(actual)[name](expected), { name: 'TypeError', message: new RegExp(name) });
      assert.throws(() => expect(actual).not[name](expected), { name: 'TypeError', message: new RegExp(name) });
    }
  }
  for (const [actual, length] of [[new Set([1, 2, 3]), 3], [undefined, 0], [null, 0], [{}, 0], [{ length: '1' }, 1], [3, 3], [[1], '1'], [[1], undefined]] as [unknown, any][]) {
    assert.throws(() => expect(actual).toHaveLength(length), TypeError);
    assert.throws(() => expect(actual).not.toHaveLength(length), TypeError);
  }
  expect(2n).toBeGreaterThan(1);
  expect(1).toBeLessThan(2n);
  expect(NaN).not.toBeGreaterThan(0);
  expect('').toHaveLength(0);
  expect((a: number, b: number) => a + b).toHaveLength(2);
  expect([1]).not.toHaveLength(2);
});

test('failures carry both values, the operator and the calling line', async () => {
  const actual = { a: 1 };
  const expected = { a: 2 };
  const error = failure(() => expect(actual).toEqual(expected));
  assert.equal(error.actual, actual);
  assert.equal(error.expected, expected);
  assert.equal(error.operator, 'toEqual');
  assert.match(error.stack!.split('\n').find(line => /^\s+at /.test(line))!, /regressions\.test/);
  assert.equal(failure(() => expect(1).not.toBe(1)).operator, 'not.toBe');
  for (const promise of [
    () => expect(Promise.resolve(1)).resolves.toBe(2),
    () => expect(Promise.reject(1)).rejects.toBe(2),
    () => expect(Promise.resolve(1)).rejects.toBe(2),
    () => expect(Promise.reject(1)).resolves.toBe(2),
  ]) {
    const rejected = await promise().then(() => assert.fail('passed'), (reason: assert.AssertionError) => reason);
    assert.equal(rejected.actual, 1);
    assert.equal(rejected.expected, 2);
    assert.match(rejected.stack!, /^AssertionError \[ERR_ASSERTION\]: Expected/);
    assert.match(rejected.stack!.split('\n').find(line => /^\s+at /.test(line))!, /regressions\.test/);
  }
});

test('the message shows differences at any depth and position', () => {
  const user = (city: string) => ({ user: { profile: { address: { city, zip: 1 } } } });
  assert.match(failure(() => expect(user('Oslo')).toEqual(user('Rome'))).message, /\n- +city: 'Rome',\n\+ +city: 'Oslo',\n +zip: 1/);
  const list = (last: number) => [...Array(300).keys(), last];
  const { message } = failure(() => expect(list(1)).toStrictEqual(list(2)));
  assert.match(message, /\n- +2\n\+ +1\n/);
  assert.doesNotMatch(message.split('+ actual')[1], /\b200\b/);
  assert.match(failure(() => expect('a\nb').toBe('a\nc')).message, /\n- /);
  assert.match(failure(() => expect({}).toBe({ a: 1 })).message, /\n- /);
  assert.match(failure(() => expect([[1]]).toBe([[1]])).message, /print the same/);
  assert.doesNotMatch(failure(() => expect(1).toBe(2)).message, /\n/);
  // Large differences stay short, and are not compared line by line.
  const large = (from: number) => Array.from({ length: 50_000 }, (_, i) => from + i);
  const start = performance.now();
  assert.ok(failure(() => expect(large(0)).toEqual(large(1e6))).message.split('\n').length < 150);
  assert.ok(performance.now() - start < 10_000);
});

test('toThrow shows what was thrown and calls the function once', async () => {
  let count = 0;
  const cause = new TypeError('the real cause');
  const fn = () => { count++; throw cause; };
  const error = failure(() => expect(fn).toThrow('expected text'));
  assert.match(error.message, /TypeError: the real cause/);
  assert.equal(error.actual, cause);
  assert.equal(error.expected, 'expected text');
  assert.equal(count, 1);
  assert.match(failure(() => expect(fn).not.toThrow()).message, /the real cause/);
  assert.match(failure(() => expect(() => {}).toThrow()).message, /Nothing was thrown/);
  await assert.rejects(expect(Promise.reject(cause)).rejects.toThrow('other'), /TypeError: the real cause/);
  expect(() => { throw undefined; }).toThrow();
});

test('call matchers show the recorded calls', () => {
  const fn = vi.fn();
  assert.match(failure(() => expect(fn).toHaveBeenCalled()).message, /Number of calls: 0/);
  fn('first', { deep: { deeper: { deepest: { x: 1 } } } });
  const once = failure(() => expect(fn).toHaveBeenCalledWith('first', { deep: { deeper: { deepest: { x: 2 } } } }));
  assert.match(once.message, /Number of calls: 1\n +1: \('first', .*x: 1/s);
  assert.match(once.message, /\n- +x: 2\n\+ +x: 1\n/);
  assert.deepEqual(once.actual, fn.mock.calls);
  assert.deepEqual(once.expected, ['first', { deep: { deeper: { deepest: { x: 2 } } } }]);
  fn('second');
  const times = failure(() => expect(fn).toHaveBeenCalledTimes(3));
  assert.match(times.message, /toHaveBeenCalledTimes\(3\)\n\nNumber of calls: 2\n[^]*2: \('second'\)/);
  assert.equal(times.expected, 3);
  assert.match(failure(() => expect(fn).not.toHaveBeenCalled()).message, /'second'/);
  for (let i = 0; i < 100; i++) fn(i);
  assert.match(failure(() => expect(fn).toHaveBeenCalledTimes(3)).message, /82 more calls/);
});

class Once {
  #it: IterableIterator<number>;
  constructor(...items: number[]) { this.#it = items.values(); }
  [Symbol.iterator]() { return this.#it; }
}

test('toHaveBeenCalledWith replays one-shot arguments across calls', () => {
  const fn = vi.fn();
  fn(new Once(1));
  fn(new Once());
  expect(fn).not.toHaveBeenCalledWith(new Once(2));

  const later = vi.fn();
  later(new Once(1));
  later(new Once(2, 3));
  expect(later).toHaveBeenCalledWith(new Once(2, 3));
});

test('arrayContaining replays both sides of one-shot comparisons', () => {
  expect([new Once(1), new Once()]).not.toEqual(expect.arrayContaining([new Once(2)]));
  expect([new Once(1), new Once(2, 3)]).toEqual(expect.arrayContaining([new Once(2, 3)]));
  expect([new Once(1, 2), new Once(1)]).toEqual(expect.arrayContaining([new Once(1), new Once(1, 2)]));
});

test('Error fields support asymmetric matchers without losing intrinsic checks', () => {
  const actual = Object.assign(new Error('x', { cause: 42 }), { code: 'E' });
  const sample = (message: string, cause: unknown, code: unknown) => Object.assign(new Error(message, { cause }), { code });
  expect(actual).toEqual(sample('x', expect.any(Number), expect.any(String)));
  expect(actual).not.toEqual(sample('y', 42, expect.any(String)));
  expect(actual).not.toEqual(sample('x', 43, expect.any(String)));
  expect(actual).not.toEqual(sample('x', 42, expect.any(Number)));
});

test('hidden iterators are compared on either side', () => {
  const it = Object.defineProperty({}, Symbol.iterator, { value: function* () { yield 1; } });
  for (const [a, b] of [[{}, it], [it, {}]]) {
    expect(a).not.toEqual(b);
    expect({ a }).not.toStrictEqual({ a: b });
    expect([a, undefined]).not.toEqual([b, undefined]);
    expect({ a, extra: undefined }).not.toEqual({ a: b });
  }
});

test('Map matching can reassign a shared key to a structural match', () => {
  const a = {};
  const actual = new Map([[a, 1], [{}, 2]]);
  expect(actual).toEqual(new Map([[a, expect.any(Number)], [{}, 1]]));
  expect(actual).toEqual(new Map([[a, 2], [{}, 1]]));
  expect(actual).not.toEqual(new Map([[a, 1], [{}, 1]]));
});

test('shared Map keys match in linear work and remain reassignable', () => {
  let reads = 0;
  const keys = Array.from({ length: 100 }, () => new Proxy({}, { ownKeys() { reads++; return []; } }));
  const actual = new Map(keys.map(key => [key, 1]));
  expect(actual).toEqual(new Map(keys.slice().reverse().map(key => [key, expect.any(Number)])));
  assert.ok(reads <= keys.length * 4, String(reads));
  expect(new Map([[keys[0], 1], [keys[1], 2]])).toEqual(new Map([[keys[0], expect.any(Number)], [keys[1], 1]]));
});

test('typed array properties expose private iterable contents', () => {
  for (const key of ['bag', Symbol('bag')]) {
    const view = (n: number) => Object.assign(new Uint8Array([1]), { [key]: new Bag(n) });
    expect(view(1)).not.toEqual(view(2));
    expect(view(1)).not.toStrictEqual(view(2));
    expect(view(1)).toStrictEqual(view(1));
  }
});

test('Set matching can reassign a shared reference', () => {
  const x = { a: undefined };
  expect(new Set([x, {}])).toEqual(new Set([x, expect.objectContaining({ a: undefined })]));
});

test('typed array properties accept matchers without weakening byte comparison', () => {
  const actual = Object.assign(new Uint8Array([1]), { n: 1 });
  const expected = (byte: number) => Object.assign(new Uint8Array([byte]), { n: expect.any(Number) });
  expect(actual).toEqual(expected(1));
  expect(actual).not.toEqual(expected(2));
});

test('array key 4294967295 does not hide preceding iterable properties', () => {
  const array = (n: number) => Object.assign([], { bag: new Bag(n), 4294967295: 0 });
  expect(array(1)).not.toEqual(array(2));
});
