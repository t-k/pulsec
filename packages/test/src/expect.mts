import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import type { Expectation } from '../index.js';
import { asymmetric, equals } from './equals.mjs';
import { callSite, describeCalls, difference, fail } from './failure.mjs';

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

/** What the function throws, wrapped because any value can be thrown. */
function thrownBy(value: unknown): { error: unknown } | undefined {
  if (typeof value !== 'function') throw new TypeError('toThrow requires a function');
  let result: unknown;
  try {
    result = value();
  } catch (error) {
    return { error };
  }
  if (isThenable(result)) {
    void Promise.resolve(result).catch(() => {});
    throw new TypeError('Use await expect(fn()).rejects.toThrow() for async functions');
  }
  return undefined;
}

function isExpectedError(value: unknown, expected?: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value);
  if (expected === undefined) return true;
  if (typeof expected === 'string') return message.includes(expected);
  if (expected instanceof RegExp) return new RegExp(expected).test(message);
  if (expected instanceof Error) return value instanceof Error && expected.message === message;
  if (typeof expected !== 'function') throw new TypeError('Expected an error constructor');
  return value instanceof expected;
}

const typeNames = ['bigint', 'boolean', 'function', 'number', 'object', 'string', 'symbol', 'undefined'];

/** Without this, a comparison with undefined is always false and passes when negated. */
function numeric(name: string, compare: (x: number | bigint, n: number | bigint) => boolean) {
  return (x: unknown, n: unknown): boolean => {
    if ((typeof x !== 'number' && typeof x !== 'bigint') || (typeof n !== 'number' && typeof n !== 'bigint')) {
      throw new TypeError(`${name} requires numbers or bigints`);
    }
    return compare(x, n);
  };
}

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
  toHaveLength: (x, n) => {
    if (typeof x?.length !== 'number') throw new TypeError('toHaveLength requires a value with a numeric length');
    if (typeof n !== 'number') throw new TypeError('toHaveLength requires a number');
    return x.length === n;
  },
  toMatch: (x: unknown, pattern: string | RegExp): boolean => {
    if (typeof x !== 'string') throw new TypeError('toMatch requires a string');
    return typeof pattern === 'string' ? x.includes(pattern) : new RegExp(pattern).test(x);
  },
  toBeGreaterThan: numeric('toBeGreaterThan', (x, n) => x > n),
  toBeGreaterThanOrEqual: numeric('toBeGreaterThanOrEqual', (x, n) => x >= n),
  toBeLessThan: numeric('toBeLessThan', (x, n) => x < n),
  toBeLessThanOrEqual: numeric('toBeLessThanOrEqual', (x, n) => x <= n),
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
  toThrow: isExpectedError,
};

const diffed = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatchObject']);

/** What the one-line message cannot show. */
function details(name: string, value: unknown, args: unknown[], negate: boolean): string | undefined {
  if (!name.startsWith('toHaveBeen')) return !negate && diffed.has(name) ? difference(value, args[0]) : undefined;
  const list = calls(value);
  const compared = name === 'toHaveBeenLastCalledWith' || (name === 'toHaveBeenCalledWith' && list.length === 1) ? list.at(-1) : undefined;
  return [describeCalls(list), !negate && compared && difference(compared, args)].filter(Boolean).join('\n\n');
}

function matchers(actual: unknown, negate = false, mode: '' | 'resolves' | 'rejects' = ''): Expectation {
  const result: Record<string, unknown> = {
    get not() { return matchers(actual, !negate, mode); },
    get resolves() { return matchers(actual, negate, 'resolves'); },
    get rejects() { return matchers(actual, negate, 'rejects'); },
  };
  for (const [name, check] of Object.entries(checks)) {
    const matcher = (...args: unknown[]): void | Promise<void> => {
      const site = mode ? callSite(matcher) : undefined;
      const operator = `${negate ? 'not.' : ''}${name}`;
      const call = (): string => `${negate ? 'not ' : ''}${name}(${args.map(arg => inspect(arg)).join(', ')})`;
      // Matchers with several arguments compare them all, and the others have one at most.
      const expected = name.endsWith('CalledWith') ? args : args[0];
      function verify(value: unknown): void {
        if (name === 'toThrow') {
          const thrown = mode === 'rejects' ? { error: value } : thrownBy(value);
          if ((thrown !== undefined && isExpectedError(thrown.error, expected)) !== negate) return;
          const outcome = thrown ? `Thrown: ${inspect(thrown.error)}` : 'Nothing was thrown.';
          fail({ message: `Expected ${mode === 'rejects' ? 'rejection' : inspect(value)} ${call()}\n\n${outcome}`, actual: thrown?.error, expected, operator }, matcher, site);
        }
        if (check(value, ...args) !== negate) return;
        const recorded = name.startsWith('toHaveBeen');
        const extra = details(name, value, args, negate);
        fail({
          message: `Expected ${recorded ? 'mock function' : inspect(value)} ${call()}${extra ? `\n\n${extra}` : ''}`,
          actual: recorded ? calls(value) : value, expected, operator,
        }, matcher, site);
      }
      if (!mode) return verify(actual);
      if (!isThenable(actual)) throw new TypeError(`${mode} requires a promise`);
      const misdirected = (message: string, value: unknown): never => fail({ message, actual: value, expected, operator: mode }, matcher, site);
      return Promise.resolve(actual).then(
        value => mode === 'resolves' ? verify(value) : misdirected(`Expected rejection, resolved with ${inspect(value)}`, value),
        reason => mode === 'rejects' ? verify(reason) : misdirected(`Expected promise to resolve, rejected with ${inspect(reason)}`, reason),
      );
    };
    result[name] = matcher;
  }
  return result as unknown as Expectation;
}

function unreachable(message?: string): never {
  assert.fail(`expected${message ? ` "${message}"` : ''} not to be reached`);
}

export const expect = Object.assign((actual: unknown): Expectation => matchers(actual), asymmetric, { unreachable });
