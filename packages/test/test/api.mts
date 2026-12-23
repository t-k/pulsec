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
test.each([[1, 'a'], [2, 'b']] as const)('%i %s', (n, s) => {
  const x: 1 | 2 = n;
  const y: 'a' | 'b' = s;
  expect(x).toBeTypeOf('number');
  expect(y).not.toBeTypeOf('number');
  // @ts-expect-error Not a typeof result.
  expect(y).toBeTypeOf('text');
});
test.each([[1, 'a'], [2, 'b']])('%i %s', (n: number, s: string) => { void n; void s; }, 1000);
it.each([{ a: 1, b: 'x' }])('$a', { timeout: 10 }, async ({ a, b }) => {
  const x: number = a;
  const y: string = b;
  void x; void y;
});
describe.each(['a', 'b'])('%s', name => { const s: string = name; void s; });
cjs.test.each`a | b
  ${1} | ${2}`('$a', ({ a, b }) => { void a; void b; });
test.each(new Set([1, 2]))('%i', n => { const x: number = n; void x; });
test.each(new Map([['a', 1]]))('%s %i', (key, n) => { const s: string = key; const x: number = n; void s; void x; });
test.skip.each([[1, 'a']])('%i %s', (n, s) => { const x: number = n; const y: string = s; void x; void y; });
it.only.each([{ a: 1 }])('$a', ({ a }) => { const x: number = a; void x; });
describe.skip.each(['a'])('%s', name => { const s: string = name; void s; });
cjs.describe.only.each`a
  ${1}`('$a', ({ a }) => { void a; });
// @ts-expect-error A string is refused at run time, too.
test.each('ab')('%s', () => {});
// @ts-expect-error
it.skip.each('ab')('%s', () => {});
// @ts-expect-error A number is no list of cases.
test.each(1)('%s', () => {});
test.skip('still there', t => { t.diagnostic('x'); });
function reach(x: 'a'): string {
  if (x === 'a') return x;
  return expect.unreachable('b');
}
void reach;
const options: RunOptions = { patterns: ['*.ts'], filter: 'unit', reporter: 'tap', concurrency: 1 };
const run: () => Promise<number> = () => runTests(options);
