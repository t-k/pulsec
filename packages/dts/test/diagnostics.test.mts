import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createDiagnosticFormatter, lineAndColumn } from '../dist/diagnostics.mjs';

const cli = path.resolve(import.meta.dirname, '../dist/bin/pulsec-dts.mjs');

function workspace(t: test.TestContext, files: Record<string, string>): string {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-position-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  return cwd;
}

test('lineAndColumn agrees with TypeScript at every offset', () => {
  for (const text of ['', 'a', 'a\nb', 'a\r\nb\r\n', '\r\r\n\n', 'あ😀\nい\u2028う\u2029え', '\n\n', 'a\rb']) {
    const source = ts.createSourceFile('a.ts', text, ts.ScriptTarget.Latest);
    for (let i = 0; i <= text.length; i++) {
      const { line, character } = source.getLineAndCharacterOfPosition(i);
      assert.deepEqual(lineAndColumn(text, i), { line: line + 1, column: character + 1 }, JSON.stringify([text, i]));
    }
  }
  assert.deepEqual(lineAndColumn('a\nbc', 99), { line: 2, column: 3 });
  assert.deepEqual(lineAndColumn('a', -1), { line: 1, column: 1 });
  // BOMは位置に数えられるが、列には数えられない。
  assert.deepEqual(lineAndColumn('\ufeffab\nc', 1), { line: 1, column: 1 });
  assert.deepEqual(lineAndColumn('\ufeffab\nc', 2), { line: 1, column: 2 });
  assert.deepEqual(lineAndColumn('\ufeffab\nc', 4), { line: 2, column: 1 });
});

test('the CLI prints file:line:col relative to the working directory', t => {
  const cwd = workspace(t, {
    'src/foo.ts': 'export const あ: string = "日本語😀";\nexport const b = f();\r\nexport const c = "😀", d = g();\n',
    'src/bom.ts': '\ufeffexport const b = f();\n',
  });
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  for (const args of [['--out-dir', 'out', 'src/foo.ts'], ['--bundle', 'src/foo.ts']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^src\/foo\.ts:2:14 \(TS9010\) /m);
    assert.match(result.stderr, /^src\/foo\.ts:3:24 \(TS9010\) /m);
    assert.doesNotMatch(result.stderr, /\[\d+\.\.\d+\]/);
  }
  assert.match(run('--out-dir', 'out', 'src/bom.ts').stderr, /^src\/bom\.ts:1:14 /);
  // 作業ディレクトリの外は、たどりにくい相対パスにしない。
  const outside = spawnSync(process.execPath, [cli, '--out-dir', path.join(cwd, 'out'), path.join(cwd, 'src/foo.ts')], {
    cwd: path.join(cwd, 'src/..', '..'), encoding: 'utf8',
  });
  assert.ok(outside.stderr.includes('src/foo.ts:2:14 '), outside.stderr);
});

test('a file that cannot be read has no position', t => {
  const cwd = workspace(t, { 'a.ts': 'x' });
  const format = createDiagnosticFormatter(cwd);
  const at = (file: string) => format({ file, start: 0, code: 'E', message: 'm' });
  assert.equal(at(path.join(cwd, 'a.ts')), 'a.ts:1:1 (E) m');
  assert.equal(at(path.join(cwd, 'none.ts')), 'none.ts (E) m');
  assert.equal(createDiagnosticFormatter()({ file: path.join(cwd, 'a.ts'), start: 0, code: 'E', message: 'm' }), path.join(cwd, 'a.ts') + ':1:1 (E) m');
});

test('a diagnostic without a known position has no line and column', t => {
  const cwd = workspace(t, { 'a.ts': 'export const x = 1;\nexport { y } from "./missing";\n' });
  const format = createDiagnosticFormatter(cwd);
  const at = (start: number, end?: number) => format({ file: path.join(cwd, 'a.ts'), start, end, code: 'E', message: 'm' });
  assert.equal(at(0, 0), 'a.ts (E) m');
  assert.equal(at(0, 1), 'a.ts:1:1 (E) m');
  assert.equal(at(3, 3), 'a.ts:1:4 (E) m');
  const result = spawnSync(process.execPath, [cli, '--bundle', 'a.ts'], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^a\.ts \(UNRESOLVED_MODULE\) .*missing/m);
  assert.doesNotMatch(result.stderr, /:1:1/);
});

test('only files inside the base get a relative path', t => {
  const cwd = workspace(t, { 'base/..a/b.ts': 'x', 'base/c/../d.ts': 'x', 'other/e.ts': 'x' });
  const base = path.join(cwd, 'base');
  const format = createDiagnosticFormatter(base);
  const at = (file: string) => format({ file, start: 1, code: 'E', message: 'm' }).split(' ')[0];
  assert.equal(at(path.join(base, '..a/b.ts')), path.join('..a', 'b.ts') + ':1:2');
  assert.equal(at(path.join(base, 'd.ts')), 'd.ts:1:2');
  // 外にあるファイル、親のディレクトリ、base自身は絶対パスのまま書く。
  assert.equal(at(path.join(cwd, 'other/e.ts')), path.join(cwd, 'other/e.ts') + ':1:2');
  assert.equal(at(cwd), cwd);
  assert.equal(at(base), base);
});
