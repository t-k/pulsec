# @pulsec/test

Run TypeScript and TSX tests with Node's test runner and the @pulsec/node loader. Install with `npm install -D @pulsec/test` on Node 22.18+ (22.x) or 24.11+.

```ts
import { describe, it, expect, vi } from '@pulsec/test';

describe('doubling', () => {
  it('records calls', () => {
    const double = vi.fn((x: number) => x * 2);
    expect(double(3)).toBe(6);
    expect(double).toHaveBeenCalledWith(3);
  });
});
```

Run `npx pulsec-test [patterns...] [options]`. Pass files, directories or quoted globs. By default the CLI finds .test and .spec files with ts, tsx, mts, cts, js, mjs or cjs extensions, skipping node_modules, dist, .git and .worktree.

- `-t, --filter <pattern>` matches test names using a regular expression.
- `--reporter <spec|tap|dot|junit>` selects output (default spec).
- `--concurrency <n>` limits parallel test files.
- `--bail` exits on the first reported failure and ends the test files that are still running. It defaults to one file at a time. Cannot be combined with `--watch`.
- `--strip` only strips types. Default transform mode supports enums, parameter properties and JSX. Supply the JSX runtime in your project.
- `-w, --watch` reruns discovered files using Node watch mode.
- `-h, --help` prints usage.
- `-V, --version` prints the package name and version.

On SIGINT or SIGTERM the runner ends its test files before it exits.

Use `test`, `it`, `describe`, `beforeAll`, `afterAll`, `beforeEach` and `afterEach` with Node test semantics. Chain `.not` or await promise assertions such as `await expect(result).resolves.toBe(42)` and `await expect(result).rejects.toThrow(/invalid/)`.

`test.each`, `it.each` and `describe.each` run once per case, and so do their `skip` and `only` forms, such as `test.only.each`. Array rows are spread into arguments, and any other row is passed as it is. Titles accept `%s`, `%d`, `%i`, `%f`, `%j`, `%o`, `%#` (index) and `%%`, and `$prop` or `$a.b` for object rows. A tagged template table works too. A string is not a list of cases, neither for the types nor at run time.

```ts
test.each([[1, 2, 3], [2, 3, 5]])('%d + %d = %d', (a, b, sum) => expect(a + b).toBe(sum));
test.each([{ name: 'a', size: 1 }])('$name has size $size', ({ size }) => expect(size).toBe(1));
test.each`
  input | output
  ${2}  | ${4}
`('doubles $input', ({ input, output }) => expect(input * 2).toBe(output));
```

`toBeGreaterThan`, `toBeLessThan` and their `OrEqual` forms require numbers or bigints, and `toHaveLength` requires a numeric `length`. Anything else is a `TypeError`, also after `.not`.

`toBeTypeOf(type)` compares `typeof value`, and an unknown type name is an error. `expect.unreachable(message?)` always throws an assertion error.

`toBe` uses `Object.is`. `toEqual` compares deeply and treats a property holding `undefined`, or an array hole, the same as a missing one, so `{ a: 1, b: undefined }` equals `{ a: 1 }`. `toStrictEqual` tells them apart. Both also require matching prototypes, so unlike Vitest, `toEqual` does not equate a class instance with a plain object. `toMatchObject(subset)` checks only the properties named by the subset, while arrays must have the same length. Other iterable objects, such as `Headers`, `URLSearchParams` and `FormData`, are also compared by their items, which consumes a generator. `toBeCloseTo(value, numDigits = 2)` passes when the difference is below `10 ** -numDigits / 2`.

`toEqual`, `toStrictEqual`, `toMatchObject`, `toHaveBeenCalledWith` and `toHaveBeenLastCalledWith` accept `expect.any(Constructor)`, `expect.anything()`, `expect.objectContaining(object)`, `expect.arrayContaining(array)`, `expect.stringContaining(string)` and `expect.stringMatching(pattern)` anywhere inside the expected value.

```ts
expect(user).toMatchObject({ id: expect.any(Number), name: expect.stringMatching(/^a/) });
```

Use `vi.fn(impl?)` or `vi.spyOn(object, method)` to record argument lists in `.mock.calls`. Override behavior with `.mockReturnValue(value)` or `.mockImplementation(fn)`. Use `.mockReset()` to clear calls and reset behavior, and `.mockRestore()` or `vi.restoreAllMocks()` to restore spied methods.

`await runTests({ cwd, patterns: ['src/**/*.test.ts'], reporter: 'tap' })` inherits stdio and returns the exit code. Options also include filter, concurrency, bail, strip and watch. Invalid options, empty discovery and launch errors reject the promise.

This package runs node:test directly. Use @pulsec/vitest for a Vitest plugin when you need Vitest configuration, module mocking or its full matcher library.
