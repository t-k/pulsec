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
  test('async', async () => {
    const result: Expectation = expect(Promise.resolve(1));
    const matchers: Matchers<Promise<void>> = result.resolves;
    await matchers.not.toBe(2);
  });
});
const options: RunOptions = { patterns: ['*.ts'], filter: 'unit', reporter: 'tap', concurrency: 1 };
const run: () => Promise<number> = () => runTests(options);
