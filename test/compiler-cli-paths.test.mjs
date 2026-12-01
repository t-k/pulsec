import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = pathToFileURL(fileURLToPath(new URL('../bin/pulsec.mjs', import.meta.url))).href;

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
