// Checks a pulsec that a package manager installed into the current directory, through the package's
// public entries. With --prebuilt, the install must not have built from source, and all three addons
// must have been opened from the platform package of the same release.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve, sep } from 'node:path';

const require = createRequire(resolve('package.json'));
// The entry is src/compiler.cjs; the package does not export its manifest.
const installed = dirname(dirname(require.resolve('pulsec')));
const { version } = JSON.parse(readFileSync(resolve(installed, 'package.json'), 'utf8'));

const { compile, emitDeclaration } = require('pulsec');
const typed = compile('export const add = (a: number, b: number): number => a + b;\n', { file: 'math.ts', sourceMap: true });
assert.equal(typed.backend, 'pulse');
assert.ok(typed.code && typed.sourceMap);
// Each of these takes a different addon: the V8 text addon, the full parser and the direct lowering.
assert.equal(compile('import { x } from "./x.js";\nexport const n: number = x;\n', { file: 'a.mts' }).backend, 'pulse');
assert.equal(compile(Buffer.from('export const answer = 42;\n'), { file: 'a.mjs' }).backend, 'javascript');
assert.equal(compile('export enum State { Ready }\nexport const View = () => <i/>;\n', { file: 'a.tsx' }).backend, 'pulse');
assert.equal(compile('export enum State { Ready }\n', { file: 'a.ts', module: 'cjs' }).backend, 'pulse');
assert.equal(emitDeclaration('export const version: string = "0.1.0";\n', { file: 'version.ts' }).backend, 'native');
const { analyzeModuleRaw } = require('pulsec/analyzer');
assert.ok(analyzeModuleRaw('import { a } from "./a"; export const b = a;\n') instanceof Uint32Array);
const { minifyJs } = require('pulsec/minifier');
assert.ok(minifyJs('export function f(alpha, beta) { return alpha + beta; }\n').length < 50);
const { bundleNative } = require('pulsec/bundler');
const bnd = bundleNative({
  entries: ['src/index.ts'],
  vfilePaths: ['src/index.ts'],
  vfileContents: ['export const x: number = 42;\n'],
});
assert.equal(bnd.chunks.length, 1);
assert.ok(bnd.chunks[0].code.includes('42'));

const opened = process.report.getReport().sharedObjects.filter(path => path.endsWith('.node')).map(path => realpathSync(path));
const names = opened.map(path => path.slice(path.lastIndexOf(sep) + 1)).sort();
const napiOnly = process.argv.includes('--napi-only');
assert.deepEqual(names, napiOnly ? ['compiler-napi.node', 'compiler.node'] : ['compiler-js.node', 'compiler-module.node', 'compiler.node']);
if (process.argv.includes('--prebuilt') || napiOnly) {
  assert.equal(existsSync(resolve(installed, 'build')), false, 'the install built from source');
  for (const path of opened) {
    const inRelease = path.includes(`${sep}@pulsec${sep}`) && path.includes(`${sep}${version}${sep}`);
    assert.ok(inRelease, `${path} is not from the platform package of ${version}`);
    if (!path.endsWith(`${sep}compiler.node`) && !path.endsWith(`${sep}compiler-napi.node`)) {
      assert.ok(path.includes(`${sep}abi${process.versions.modules}${sep}`), path);
    }
  }
  if (process.platform !== 'win32') {
    const compilerAddon = opened.find(path => path.endsWith(`${sep}compiler.node`));
    assert.ok(compilerAddon, 'compiler.node was not opened');
    const checkBin = resolve(dirname(compilerAddon), 'pulsec-check-c');
    assert.equal(existsSync(checkBin), true, `${checkBin} is missing from the platform package`);
    const probe = spawnSync(checkBin, [], { encoding: 'utf8' });
    assert.equal(probe.error, undefined, probe.error?.message);
    assert.equal(probe.status, 2, probe.stderr);
    assert.ok(probe.stderr.includes('pulsec-check-c'), probe.stderr);
  }
}

// The import condition of the package's exports, in a process of its own.
const esm = spawnSync(process.execPath, ['--input-type=module', '--eval',
  `import { compile } from 'pulsec'; if (compile('export const x: number = 1;\\n').backend !== 'pulse') process.exit(1);`],
{ encoding: 'utf8' });
assert.equal(esm.status, 0, esm.stderr);
console.log(`pulsec ${version} works on Node.js ${process.versions.node} (ABI ${process.versions.modules}, ${process.platform} ${process.arch})`);
