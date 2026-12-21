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
- `--bail` exits on the first reported failure. It defaults to one file at a time. Tests already started may still run. Cannot be combined with `--watch`.
- `--strip` only strips types. Default transform mode supports enums, parameter properties and JSX. Supply the JSX runtime in your project.
- `-w, --watch` reruns discovered files using Node watch mode.
- `-h, --help` prints usage.

Use `test`, `it`, `describe`, `beforeAll`, `afterAll`, `beforeEach` and `afterEach` with Node test semantics. Assertions use strict equality for `toBe` and deep strict equality for both `toEqual` and `toStrictEqual`. Chain `.not` or await promise assertions such as `await expect(result).resolves.toBe(42)` and `await expect(result).rejects.toThrow(/invalid/)`.

Use `vi.fn(impl?)` or `vi.spyOn(object, method)` to record argument lists in `.mock.calls`. Override behavior with `.mockReturnValue(value)` or `.mockImplementation(fn)`. Use `.mockReset()` to clear calls and reset behavior, and `.mockRestore()` or `vi.restoreAllMocks()` to restore spied methods.

`await runTests({ cwd, patterns: ['src/**/*.test.ts'], reporter: 'tap' })` inherits stdio and returns the exit code. Options also include filter, concurrency, bail, strip and watch. Invalid options, empty discovery and launch errors reject the promise.

This package runs node:test directly. Use @pulsec/vitest for a Vitest plugin when you need Vitest configuration, module mocking or its full matcher library.
