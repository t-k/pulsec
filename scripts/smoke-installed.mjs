// Checks a pulsec that a package manager installed into the current directory. With --prebuilt, the
// install must not have built from source, so every native answer comes from the platform package.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(resolve('package.json'));
// The entry is src/compiler.cjs; the package does not export its manifest.
const installed = dirname(dirname(require.resolve('pulsec')));
if (process.argv.includes('--prebuilt')) {
  assert.equal(existsSync(resolve(installed, 'build')), false, 'the install built from source');
}

const { compile, emitDeclaration } = require('pulsec');
const typed = compile('export const add = (a: number, b: number): number => a + b;\n', { file: 'math.ts', sourceMap: true });
assert.equal(typed.backend, 'pulse');
assert.ok(typed.code && typed.sourceMap);
// Each of these takes a different addon: the full parser, the V8 text validator and the direct lowering.
assert.equal(compile('import { x } from "./x.js";\nexport const n: number = x;\n', { file: 'a.mts' }).backend, 'pulse');
assert.equal(compile(Buffer.from('export const answer = 42;\n'), { file: 'a.mjs' }).backend, 'javascript');
assert.equal(compile('export enum State { Ready }\nexport const View = () => <i/>;\n', { file: 'a.tsx' }).backend, 'pulse');
assert.equal(emitDeclaration('export const version: string = "0.1.0";\n', { file: 'version.ts' }).backend, 'native');

const esm = await import(require.resolve('pulsec').replace(/compiler\.cjs$/, 'compiler.mjs'));
assert.equal(esm.compile('export const x: number = 1;\n').backend, 'pulse');
console.log(`pulsec works on Node.js ${process.versions.node} (ABI ${process.versions.modules}, ${process.platform} ${process.arch})`);
