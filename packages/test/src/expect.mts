import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import type { Expectation } from '../index.js';
import { asymmetric, equals } from './equals.mjs';

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

function calls(value: unknown): unknown[][] {
  const mock = typeof value === 'function' && 'mock' in value && value.mock;
  if (!mock || typeof mock !== 'object' || !('calls' in mock) || !Array.isArray(mock.calls)) {
    throw new TypeError('Expected a mock function');
  }
  return mock.calls;
}

function throws(value: unknown, expected?: unknown, rejected = false): boolean {
  if (!rejected) {
    if (typeof value !== 'function') throw new TypeError('toThrow requires a function');
    let result: unknown;
    try {
      result = value();
    } catch (error) {
      return throws(error, expected, true);
    }
    if (isThenable(result)) {
      void Promise.resolve(result).catch(() => {});
      throw new TypeError('Use await expect(fn()).rejects.toThrow() for async functions');
    }
    return false;
  }
  const message = value instanceof Error ? value.message : String(value);
  if (expected === undefined) return true;
  if (typeof expected === 'string') return message.includes(expected);
  if (expected instanceof RegExp) return new RegExp(expected).test(message);
  if (expected instanceof Error) return value instanceof Error && expected.message === message;
  if (typeof expected !== 'function') throw new TypeError('Expected an error constructor');
  return value instanceof expected;
}

const typeNames = ['bigint', 'boolean', 'function', 'number', 'object', 'string', 'symbol', 'undefined'];

const checks: Record<string, (actual: any, ...args: any[]) => boolean> = {
  toBe: Object.is,
  toEqual: (x, expected) => equals(x, expected, 'equal'),
  toStrictEqual: (x, expected) => equals(x, expected, 'strict'),
  toMatchObject: (x, subset) => {
    if (typeof x !== 'object' || !x || typeof subset !== 'object' || !subset) throw new TypeError('toMatchObject requires objects');
    return equals(x, subset, 'subset');
  },
  toBeCloseTo: (x, expected, numDigits = 2) => {
    if (typeof x !== 'number' || typeof expected !== 'number') throw new TypeError('toBeCloseTo requires numbers');
    // Equality first: the difference of two equal infinities is NaN.
    return x === expected || Math.abs(expected - x) < 10 ** -numDigits / 2;
  },
  toBeTruthy: Boolean,
  toBeFalsy: x => !x,
  toBeNull: x => x === null,
  toBeUndefined: x => x === undefined,
  toBeDefined: x => x !== undefined,
  toContain: (x, item) => typeof x === 'string' ? x.includes(item) : [...x].includes(item),
  toHaveLength: (x, n) => x.length === n,
  toMatch: (x: unknown, pattern: string | RegExp): boolean => {
    if (typeof x !== 'string') throw new TypeError('toMatch requires a string');
    return typeof pattern === 'string' ? x.includes(pattern) : new RegExp(pattern).test(x);
  },
  toBeGreaterThan: (x, n) => x > n,
  toBeGreaterThanOrEqual: (x, n) => x >= n,
  toBeLessThan: (x, n) => x < n,
  toBeLessThanOrEqual: (x, n) => x <= n,
  toBeInstanceOf: (x, ctor) => x instanceof ctor,
  toBeTypeOf: (x, type) => {
    // 綴りの誤りは、notを付けると常に通ってしまう。
    if (!typeNames.includes(type)) throw new TypeError(`toBeTypeOf expects one of: ${typeNames.join(', ')}`);
    return typeof x === type;
  },
  toHaveBeenCalled: x => calls(x).length > 0,
  toHaveBeenCalledTimes: (x, n) => calls(x).length === n,
  toHaveBeenCalledWith: (x, ...args) => calls(x).some(call => equals(call, args, 'equal')),
  toHaveBeenLastCalledWith: (x, ...args) => {
    const last = calls(x).at(-1);
    return last !== undefined && equals(last, args, 'equal');
  },
  toThrow: throws,
};

function matchers(actual: unknown, negate = false, mode: '' | 'resolves' | 'rejects' = ''): Expectation {
  const result: Record<string, unknown> = {
    get not() { return matchers(actual, !negate, mode); },
    get resolves() { return matchers(actual, negate, 'resolves'); },
    get rejects() { return matchers(actual, negate, 'rejects'); },
  };
  for (const [name, check] of Object.entries(checks)) {
    result[name] = (...args: unknown[]): void | Promise<void> => {
      function verify(value: unknown): void {
        const matched = name === 'toThrow' ? throws(value, args[0], mode === 'rejects') : check(value, ...args);
        if (matched === negate) {
          assert.fail(`Expected ${inspect(value)} ${negate ? 'not ' : ''}${name}(${args.map(arg => inspect(arg)).join(', ')})`);
        }
      }
      if (!mode) return verify(actual);
      if (!isThenable(actual)) throw new TypeError(`${mode} requires a promise`);
      return Promise.resolve(actual).then(
        value => mode === 'resolves' ? verify(value) : assert.fail(`Expected rejection, resolved with ${inspect(value)}`),
        reason => mode === 'rejects' ? verify(reason) : assert.fail(`Expected promise to resolve, rejected with ${inspect(reason)}`),
      );
    };
  }
  return result as unknown as Expectation;
}

function unreachable(message?: string): never {
  assert.fail(`expected${message ? ` "${message}"` : ''} not to be reached`);
}

export const expect = Object.assign((actual: unknown): Expectation => matchers(actual), asymmetric, { unreachable });
