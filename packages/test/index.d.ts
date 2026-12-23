import type { describe as nodeDescribe, it as nodeIt, test as nodeTest, TestOptions } from 'node:test';

export { before as beforeAll, after as afterAll, beforeEach, afterEach } from 'node:test';

type Awaitable = void | Promise<void>;
/** Registers one test or suite per row. `options` is a `node:test` options object or a timeout in milliseconds. */
export interface EachRegister<Args extends readonly any[]> {
  (name: string, fn: (...args: Args) => Awaitable, options?: TestOptions | number): void;
  (name: string, options: TestOptions, fn: (...args: Args) => Awaitable): void;
}
/**
 * Titles accept `%s`, `%d`, `%i`, `%f`, `%j`, `%o` and `%O` for the arguments in order, `%#` and `%$` for the
 * row number from 0 and from 1, `%%` for a percent sign, and `$prop` or `$prop.nested` for object rows.
 * The cases are an array or another iterable object. A string is refused, although it is iterable.
 */
export interface Each {
  /** Array rows are spread over the arguments. */
  <const T extends readonly [any, ...any[]]>(cases: Iterable<T> & object): EachRegister<{ -readonly [K in keyof T]: T[K] }>;
  <T extends readonly any[]>(cases: Iterable<T> & object): EachRegister<T>;
  /** Other rows are passed as the only argument. */
  <T>(cases: Iterable<T> & object): EachRegister<[T]>;
  /** A table whose first line names the columns: a | b | expected */
  (header: TemplateStringsArray, ...values: any[]): EachRegister<[Record<string, any>]>;
}
type WithEach<F extends { skip: unknown; only: unknown }> = F & {
  readonly each: Each;
  readonly skip: F['skip'] & { readonly each: Each };
  readonly only: F['only'] & { readonly each: Each };
};
export const describe: WithEach<typeof nodeDescribe>;
export const it: WithEach<typeof nodeIt>;
export const test: WithEach<typeof nodeTest>;

export interface Matchers<R = void> {
  readonly not: Matchers<R>;
  toBe(expected: unknown): R;
  toEqual(expected: unknown): R;
  toStrictEqual(expected: unknown): R;
  toMatchObject(subset: object): R;
  toBeCloseTo(expected: number, numDigits?: number): R;
  toBeTruthy(): R;
  toBeFalsy(): R;
  toBeNull(): R;
  toBeUndefined(): R;
  toBeDefined(): R;
  toContain(item: unknown): R;
  toHaveLength(length: number): R;
  toMatch(pattern: string | RegExp): R;
  toThrow(expected?: string | RegExp | Error | (abstract new (...args: any[]) => Error)): R;
  toBeGreaterThan(value: number | bigint): R;
  toBeGreaterThanOrEqual(value: number | bigint): R;
  toBeLessThan(value: number | bigint): R;
  toBeLessThanOrEqual(value: number | bigint): R;
  toBeInstanceOf(ctor: abstract new (...args: any[]) => unknown): R;
  toBeTypeOf(type: 'bigint' | 'boolean' | 'function' | 'number' | 'object' | 'string' | 'symbol' | 'undefined'): R;
  toHaveBeenCalled(): R;
  toHaveBeenCalledTimes(count: number): R;
  toHaveBeenCalledWith(...args: unknown[]): R;
  toHaveBeenLastCalledWith(...args: unknown[]): R;
}

export interface Expectation extends Matchers {
  readonly not: Expectation;
  readonly resolves: Matchers<Promise<void>>;
  readonly rejects: Matchers<Promise<void>>;
}
/** Matchers that stand in for a value inside an expected structure. */
export interface AsymmetricMatchers {
  any(constructor: (abstract new (...args: any[]) => unknown) | ((...args: any[]) => unknown)): any;
  anything(): any;
  objectContaining(object: object): any;
  arrayContaining(array: readonly unknown[]): any;
  stringContaining(substring: string): any;
  stringMatching(pattern: string | RegExp): any;
}
export const expect: ((actual: unknown) => Expectation) & AsymmetricMatchers & {
  /** Always throws an AssertionError. Marks code that a correct run never gets to. */
  unreachable(message?: string): never;
};

type Callable = (...args: any[]) => any;
export interface Mock<F extends Callable = Callable> {
  (...args: Parameters<F>): ReturnType<F>;
  readonly mock: { readonly calls: Parameters<F>[] };
  mockImplementation(impl: F): this;
  mockReturnValue(value: ReturnType<F>): this;
  mockReset(): this;
  mockRestore(): void;
}
export const vi: {
  fn<F extends Callable = Callable>(impl?: F): Mock<F>;
  spyOn<T extends object, K extends keyof T>(obj: T, method: K & (T[K] extends Callable ? K : never)): Mock<Extract<T[K], Callable>>;
  restoreAllMocks(): void;
};

export interface RunOptions {
  cwd?: string;
  patterns?: string[];
  filter?: string;
  reporter?: 'spec' | 'tap' | 'dot' | 'junit';
  concurrency?: number;
  watch?: boolean;
  strip?: boolean;
  bail?: boolean;
}
export function runTests(options?: RunOptions): Promise<number>;
