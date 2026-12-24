import { inspect, isDeepStrictEqual, types } from 'node:util';

/** 'equal' ignores undefined properties, 'strict' does not, 'subset' only requires what the expected value names. */
export type Mode = 'equal' | 'strict' | 'subset';
type Seen = [object, object][];

const KEYED = new Set(['[object Object]', '[object Array]', '[object Arguments]']);
const tag = (value: unknown): string => Object.prototype.toString.call(value);
const enumerable = (value: object, key: PropertyKey): boolean => Object.prototype.propertyIsEnumerable.call(value, key);
/** Not enumerable, but compared by isDeepStrictEqual. */
const errorKeys = ['cause', 'errors'];
const keys = (value: object): PropertyKey[] => Reflect.ownKeys(value).filter(key => enumerable(value, key));

/** Iterable objects may keep their items in private state, which isDeepStrictEqual does not see. */
const opaque = (value: object): value is Iterable<unknown> =>
  typeof (value as Partial<Iterable<unknown>>)[Symbol.iterator] === 'function' && !Array.isArray(value) &&
  !types.isSet(value) && !types.isMap(value) && !ArrayBuffer.isView(value) && !types.isArgumentsObject(value);
const isIndex = (key: string): boolean => String(Number(key) >>> 0) === key;

/** Whether isDeepStrictEqual may have overlooked a difference somewhere inside the value. */
function hidesItems(root: object): boolean {
  const visited = new Set<object>([root]);
  const visit = (value: unknown): void => {
    if (typeof value === 'object' && value) visited.add(value);
  };
  // A set also iterates over what is added on the way.
  for (const value of visited) {
    if (opaque(value)) return true;
    if (ArrayBuffer.isView(value)) continue;
    if (types.isMap(value)) {
      for (const [key, item] of value) {
        visit(key);
        visit(item);
      }
    } else if (types.isSet(value)) {
      for (const item of value) visit(item);
    } else if (types.isNativeError(value)) {
      for (const key of errorKeys) visit(Reflect.get(value, key));
    }
    const names = Object.keys(value);
    // Other names of an array follow its indices, whose items are much faster to read by number.
    const dense = Array.isArray(value) && names.length >= value.length;
    if (dense) for (let i = 0; i < value.length; i++) visit(value[i]);
    for (let i = names.length - 1; i >= 0 && !(dense && isIndex(names[i])); i--) visit(Reflect.get(value, names[i]));
    for (const key of Object.getOwnPropertySymbols(value)) if (enumerable(value, key)) visit(Reflect.get(value, key));
  }
  return false;
}

/** Stops at the first difference, so that only equal iterables have to be finite. */
function sameItems(actual: Iterable<unknown>, expected: Iterable<unknown>, same: (actual: unknown, expected: unknown) => boolean): boolean {
  const items = actual[Symbol.iterator]();
  for (const item of expected) {
    const next = items.next();
    if (next.done) return false;
    if (!same(next.value, item)) {
      items.return?.();
      return false;
    }
  }
  if (items.next().done) return true;
  items.return?.();
  return false;
}

class Asymmetric {
  readonly name: string;
  readonly sample: unknown[];
  readonly matches: (actual: unknown, seen: Seen) => boolean;

  constructor(name: string, sample: unknown[], matches: (actual: unknown, seen: Seen) => boolean) {
    this.name = name;
    this.sample = sample;
    this.matches = matches;
  }

  [inspect.custom](): string {
    return `expect.${this.name}(${this.sample.map(value => inspect(value)).join(', ')})`;
  }
}

export function equals(actual: unknown, expected: unknown, mode: Mode, seen: Seen = []): boolean {
  if (expected instanceof Asymmetric) return expected.matches(actual, seen);
  if (actual instanceof Asymmetric) return actual.matches(expected, seen);
  if (Object.is(actual, expected)) return true;
  if (typeof actual !== 'object' || typeof expected !== 'object' || !actual || !expected) return false;
  // Values without matchers or ignorable properties need no traversal of our own.
  if (mode !== 'subset' && !seen.length && isDeepStrictEqual(actual, expected) && !hidesItems(actual)) return true;
  // A pair already under comparison is a cycle: it holds unless something else differs.
  if (seen.some(([a, e]) => a === actual && e === expected)) return true;
  seen.push([actual, expected]);
  try {
    return compare(actual, expected, mode, seen);
  } finally {
    seen.pop();
  }
}

/** Pairs every actual item with a distinct expected one, reassigning earlier pairs when a matcher overlaps. */
function paired<T>(actual: T[], expected: T[], same: (actual: T, expected: T) => boolean): boolean {
  const owner: number[] = [];
  const claim = (i: number, tried: Set<number>): boolean => expected.some((candidate, j) => {
    if (tried.has(j) || !same(actual[i], candidate)) return false;
    tried.add(j);
    if (owner[j] !== undefined && !claim(owner[j], tried)) return false;
    owner[j] = i;
    return true;
  });
  return actual.length === expected.length && actual.every((_, i) => claim(i, new Set()));
}

function compare(actual: object, expected: object, mode: Mode, seen: Seen): boolean {
  const same = (a: unknown, e: unknown): boolean => equals(a, e, mode, seen);
  const kind = tag(expected);
  const itemsDiffer = (): boolean => opaque(expected) && !(opaque(actual) && sameItems(actual, expected, same));
  if (mode === 'subset' && !Array.isArray(expected) && KEYED.has(kind)) {
    if (itemsDiffer()) return false;
    return keys(expected).every(key => key in actual && same(Reflect.get(actual, key), Reflect.get(expected, key)));
  }
  if (tag(actual) !== kind) return false;
  if (mode !== 'subset' && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    if (mode === 'subset') return Array.from(expected, (item, i) => same(actual[i], item)).every(Boolean);
  } else if (actual instanceof Set && expected instanceof Set) {
    if (actual.size !== expected.size) return false;
    const extra = [...actual].filter(value => !expected.has(value));
    if (!paired(extra, [...expected].filter(value => !actual.has(value)), same)) return false;
  } else if (actual instanceof Map && expected instanceof Map) {
    if (actual.size !== expected.size) return false;
    const entries: [unknown, unknown][] = [...actual];
    if (!entries.every(([key, value]) => !expected.has(key) || same(value, expected.get(key)))) return false;
    const extra = entries.filter(([key]) => !expected.has(key));
    const missing = ([...expected] as [unknown, unknown][]).filter(([key]) => !actual.has(key));
    if (!paired(extra, missing, ([k, v], [ek, ev]) => same(k, ek) && same(v, ev))) return false;
  } else if (!KEYED.has(kind)) {
    // Dates, errors, typed arrays and other built-ins keep Node's comparison.
    if (!isDeepStrictEqual(actual, expected)) return false;
    if (ArrayBuffer.isView(expected)) return true;
    if (types.isNativeError(expected) && !errorKeys.every(key => same(Reflect.get(actual, key), Reflect.get(expected, key)))) return false;
  }
  if (itemsDiffer()) return false;
  if (mode === 'strict') {
    const own = keys(actual);
    return own.length === keys(expected).length &&
      own.every(key => enumerable(expected, key) && same(Reflect.get(actual, key), Reflect.get(expected, key)));
  }
  const read = (value: object, key: PropertyKey): unknown => enumerable(value, key) ? Reflect.get(value, key) : undefined;
  return [...new Set([...keys(actual), ...keys(expected)])].every(key => same(read(actual, key), read(expected, key)));
}

const PRIMITIVES = new Map<unknown, string>([
  [String, 'string'], [Number, 'number'], [Boolean, 'boolean'], [BigInt, 'bigint'], [Symbol, 'symbol'], [Function, 'function'],
]);

export const asymmetric = {
  any(constructor: unknown): any {
    if (typeof constructor !== 'function') throw new TypeError('expect.any requires a constructor');
    const primitive = PRIMITIVES.get(constructor);
    return new Asymmetric('any', [constructor], value => {
      if (constructor === Object) return typeof value === 'object';
      if (constructor === Array) return Array.isArray(value);
      return (primitive !== undefined && typeof value === primitive) || value instanceof constructor;
    });
  },
  anything(): any {
    return new Asymmetric('anything', [], value => value !== null && value !== undefined);
  },
  objectContaining(object: object): any {
    if (typeof object !== 'object' || !object) throw new TypeError('expect.objectContaining requires an object');
    return new Asymmetric('objectContaining', [object], (value, seen) =>
      (typeof value === 'object' || typeof value === 'function') && value !== null &&
      keys(object).every(key => key in value && equals(Reflect.get(value, key), Reflect.get(object, key), 'equal', seen)));
  },
  arrayContaining(array: readonly unknown[]): any {
    if (!Array.isArray(array)) throw new TypeError('expect.arrayContaining requires an array');
    return new Asymmetric('arrayContaining', [array], (value, seen) =>
      Array.isArray(value) && array.every(item => value.some(other => equals(other, item, 'equal', seen))));
  },
  stringContaining(substring: string): any {
    if (typeof substring !== 'string') throw new TypeError('expect.stringContaining requires a string');
    return new Asymmetric('stringContaining', [substring], value => typeof value === 'string' && value.includes(substring));
  },
  stringMatching(pattern: string | RegExp): any {
    if (typeof pattern !== 'string' && !(pattern instanceof RegExp)) throw new TypeError('expect.stringMatching requires a string or RegExp');
    const source = new RegExp(pattern);
    // A fresh copy per test, so that a global or sticky flag carries no position between values.
    return new Asymmetric('stringMatching', [pattern], value => typeof value === 'string' && new RegExp(source).test(value));
  },
};
