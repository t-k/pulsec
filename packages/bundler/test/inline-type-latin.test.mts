// Two shapes from real projects that the bundler declined: named specifiers that are all inline types in a file
// that only the fast path reads, and Latin names outside ASCII. The oracle runs the bundle.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');

function run(files: Record<string, string>): { value: unknown; code: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bundle-latin-'));
  try {
    for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), source);
    const { code } = bundle({ entry: 'index.ts', cwd: tmp, format: 'iife', globalName: 'out', treeshake: true });
    const context: Record<string, unknown> = {};
    vm.createContext(context);
    vm.runInContext(code, context);
    return { value: JSON.parse(vm.runInContext('JSON.stringify(out.result)', context)), code };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('all-type inline specifiers beside a private member in a new expression', () => {
  const { value } = run({
    'q1.ts': 'export type A = number; export type B = string;\n(globalThis as any).loadedImport = true;\n',
    'q2.ts': 'export type C = number; export type D = string;\n(globalThis as any).loadedReexport = true;\n',
    'index.ts': "import {type A, type B} from './q1.ts';\n" +
      'class K { #q = Array; m(a: A, b?: B) { return new this.#q(a).length; } }\n' +
      "export {type C, type D} from './q2.ts';\nexport const result = [new K().m(3), (globalThis as any).loadedImport, (globalThis as any).loadedReexport];\n",
  });
  assert.deepEqual(value, [3, true, true]);
});

test('the same Latin name in two modules stays two bindings', () => {
  const { value } = run({
    'a.ts': "const Æ: string = 'a';\nexport const first = (): string => Æ;\n",
    'b.ts': "const Æ: string = 'b';\nexport const second = (): string => Æ;\n",
    'index.ts': "import { first } from './a.ts';\nimport { second } from './b.ts';\n" +
      "const M = new Map<string, string>(Object.entries({ Æ: 'Ae', ø: 'o' }));\n" +
      'export const result = [first(), second(), [...M]];\n',
  });
  assert.deepEqual(value, ['a', 'b', [['Æ', 'Ae'], ['ø', 'o']]]);
});
