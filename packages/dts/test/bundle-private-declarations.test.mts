import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { bundleDeclarationsSync } from '../dist/index.mjs';

const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');

/** The names that TypeScript lets an importer of the declaration file use. */
function exportedNames(code: string): string[] {
  const host = ts.createCompilerHost({});
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, target) => name === 'out.d.ts' ? ts.createSourceFile(name, code, target, true) : read(name, target);
  host.fileExists = name => name === 'out.d.ts';
  const program = ts.createProgram(['out.d.ts'], { noLib: true, types: [] }, host);
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(program.getSourceFile('out.d.ts')!);
  assert.ok(module, code);
  return checker.getExportsOfModule(module).map(symbol => symbol.name).sort();
}

test('a bundled declaration file exports only what its entry exports', () => {
  const cases: Array<[Record<string, string>, string[]]> = [
    [{ 'e.ts': 'interface Hidden { h: 1 }\nexport interface Pub { p: Hidden }\n' }, ['Pub']],
    [{
      'e.ts': 'import type { Dep } from "./impl";\nexport interface Pub { d: Dep }\n',
      'impl.ts': 'export interface Inner { i: 1 }\nexport interface Dep { i: Inner }\n',
    }, ['Pub']],
    [{
      'e.ts': 'import { helper } from "./impl";\nexport function run(): number { return helper(); }\n',
      'impl.ts': 'export interface Leak { a: 1 }\nexport function helper(): number { return 1; }\n',
    }, ['run']],
    [{ 'e.ts': 'interface Hidden { h: 1 }\nexport default class Main { p: Hidden = { h: 1 } }\n' }, ['default']],
    [{ 'e.ts': 'export * as ns from "./impl";\ninterface Hidden { h: 1 }\nexport interface Pub { p: Hidden }\n', 'impl.ts': 'export const a: number = 1;\n' }, ['Pub', 'ns']],
    [{ 'e.ts': 'interface Hidden { h: 1 }\ninterface Pub { p: Hidden }\nexport type { Pub };\n' }, ['Pub']],
  ];
  for (const [files, expected] of cases) {
    const { code, diagnostics } = bundleDeclarationsSync({ entry: 'e.ts', files });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(exportedNames(code!), expected, code!);
  }
});

test('src/dts-assemble.cts stays synchronized with packages/dts/src/assemble-core.cts', () => {
  const rootCopy = readFileSync(new URL('../../../src/dts-assemble.cts', import.meta.url), 'utf8');
  const pkgCopy = readFileSync(new URL('../src/assemble-core.cts', import.meta.url), 'utf8');
  assert.equal(rootCopy, pkgCopy);
});
