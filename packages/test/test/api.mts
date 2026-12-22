import { describe, it, test, beforeAll, afterAll, beforeEach, afterEach, expect, vi, runTests, type RunOptions, type Mock, type Expectation, type Matchers } from '@pulsec/test';
import cjs = require('@pulsec/test');

describe('types', () => {
  for (const hook of [beforeAll, afterAll, beforeEach, afterEach]) hook(() => {});
  const fn: Mock<(x: number) => number> = vi.fn((x: number) => x);
  it('mock', () => {
    const n: number = fn.mockImplementation(x => x + 1).mockReturnValue(2)(1);
    cjs.expect(fn.mock.calls[0]).toEqual([1]);
    vi.spyOn({ fn }, 'fn').mockReturnValue(n).mockRestore();
    vi.restoreAllMocks();
    // @ts-expect-error Return values must match the implementation.
    fn.mockReturnValue('bad');
  });
  test('matcher types', () => {
    expect({ a: 1.5 }).toMatchObject({ a: expect.any(Number) });
    expect(1.5).not.toBeCloseTo(2);
    expect(1.5).toBeCloseTo(1.5, 3);
    expect(fn).toHaveBeenLastCalledWith(expect.anything());
    const nested: { list: number[]; name: string; id: symbol } = {
      list: expect.arrayContaining([1]),
      name: expect.stringMatching(/a/),
      id: expect.any(Symbol),
    };
    cjs.expect(nested).toEqual(cjs.expect.objectContaining({ name: cjs.expect.stringContaining('a') }));
    // @ts-expect-error The digit count is a number.
    expect(1).toBeCloseTo(1, '2');
  });
  test('async', async () => {
    const result: Expectation = expect(Promise.resolve(1));
    const matchers: Matchers<Promise<void>> = result.resolves;
    await matchers.not.toBe(2);
  });
});
const options: RunOptions = { patterns: ['*.ts'], filter: 'unit', reporter: 'tap', concurrency: 1 };
const run: () => Promise<number> = () => runTests(options);
