import type { RunOptions } from '../index.js';

export { before as beforeAll, after as afterAll, beforeEach, afterEach } from 'node:test';
export { describe, it, test } from './each.mjs';
export { expect } from './expect.mjs';
export { vi } from './mock.mjs';

/** Loaded on demand, because every test file imports this module and hardly any runs tests itself. */
export async function runTests(options?: RunOptions): Promise<number> {
  return (await import('./runner.mjs')).runTests(options);
}
