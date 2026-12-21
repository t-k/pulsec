import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = pathToFileURL(fileURLToPath(new URL('../dist/bin/pulsec.mjs', import.meta.url))).href;

// Runs the command line in a process that cannot load TypeScript, so only the native routes can answer.
function run(cwd, args) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'typescript') throw Object.assign(new Error('typescript is not installed'), { code: 'MODULE_NOT_FOUND' });
      return next(specifier, context);
    } });
    process.argv.splice(2, 0, ...${JSON.stringify(args)});
    await import(${JSON.stringify(cli)});
  `], { cwd, encoding: 'utf8', timeout: 15_000 });
}

function mapOf(output) {
  const encoded = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)/.exec(output)?.[1];
  return encoded === undefined ? undefined : JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
}

test('a source map for a path in the form of the system needs no TypeScript', t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'src'));
  writeFileSync(join(base, 'src/a.mjs'), 'export const x = 1;\n');
  writeFileSync(join(base, 'src/b.ts'), 'export const y: number = 2;\n');
  // The separator is a backslash on Windows, where the map is then made from the path with slashes.
  for (const [path, name] of [[`.${sep}src${sep}a.mjs`, 'a.mjs'], [join(base, 'src', 'b.ts'), 'b.ts'], ['src/a.mjs', 'a.mjs']]) {
    const result = run(base, ['--source-map', path]);
    assert.equal(result.status, 0, path + '\n' + result.stderr);
    assert.deepEqual(mapOf(result.stdout)?.sources, [name], path);
  }
});

test('a diagnostic names the file as it was given', t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'src'));
  writeFileSync(join(base, 'src/bad.mjs'), 'export { missing };\n');
  const path = `.${sep}src${sep}bad.mjs`;
  const result = run(base, [path]);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.startsWith(path + ' ['), result.stderr);
});

test('enum runtime properties and unrelated JSX escapes compile without the TypeScript peer', t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const pad = '/*' + 'x'.repeat(9000) + '*/\n';
  writeFileSync(join(base, 'property.ts'), pad + [
    '// enum config { an example in a comment',
    'const example = "enum config {";',
    'namespace NS { export enum config { A = 4 } }',
    'enum Other { A = 4 }',
    'enum configs { A = 4 }',
    'enum safety { A = 4 }',
    'const config = { Other: { module: 2 } };',
    'namespace Runtime { export enum Nested { A = config.Other.module - 1 } }',
    'export enum E { Y = config.Other.module - 1, Z = globalThis.Math.PI - 1, W = config?.Other.module - 1 }',
    'export const nested = Runtime.Nested.A;',
  ].join('\n'));
  writeFileSync(join(base, 'escape.tsx'), String.raw`export const x = <svg:path>{'\u005fjsx'}</svg:path>;`);
  const property = run(base, ['property.ts']);
  assert.ifError(property.error);
  assert.equal(property.status, 0, property.stderr);
  const code = property.stdout.replace(/\bexport (?=var E|const nested)/g, '');
  assert.deepEqual(new Function(code + '\nreturn [E.Y, E.Z, E.W, nested];')(), [1, Math.PI - 1, 1, 1]);
  const escape = run(base, ['escape.tsx']);
  assert.ifError(escape.error);
  assert.equal(escape.status, 0, escape.stderr);
  assert.match(escape.stdout, /_jsx_1\("svg:path",/);
});

test('many ordinary enum qualifier names compile without the TypeScript peer', t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const declarations = Array.from({ length: 129 }, (_, i) => 'const config' + i + ' = { n: 2 };');
  const accesses = Array.from({ length: declarations.length }, (_, i) => 'config' + i + '.n');
  const pad = '/*' + 'x'.repeat(9000) + '*/\n';
  const source = pad + declarations.join('\n') + '\nexport enum E { Y = ' + accesses.join(' - ') + ' }';
  writeFileSync(join(base, 'many-properties.ts'), source);
  const result = run(base, ['many-properties.ts']);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(new Function(result.stdout.replace('export var E', 'var E') + '\nreturn E.Y;')(), -254);
});
