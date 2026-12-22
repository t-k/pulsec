export { describe, it, test, before as beforeAll, after as afterAll, beforeEach, afterEach } from 'node:test';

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
export const expect: ((actual: unknown) => Expectation) & AsymmetricMatchers;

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
