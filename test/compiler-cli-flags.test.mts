import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const bin = fileURLToPath(new URL('../dist/bin/pulsec.mjs', import.meta.url));

function cli(args: string[], input = '') {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', input });
  return { status, stdout, stderr };
}

test('--version and -V print the name and the version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const args of [['--version'], ['-V'], ['missing.ts', '--version']]) {
    assert.deepEqual(cli(args), { status: 0, stdout: `${pkg.name} ${pkg.version}\n`, stderr: '' });
  }
});

test('--no-verbatim-module-syntax drops an import that only types read', () => {
  const source = 'import { T, v } from "./m";\nimport { U } from "./n";\nexport const x: T = v as U;\n';
  const kept = cli(['-'], source);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /\bT\b[^]*"\.\/n"/);
  assert.deepEqual(cli(['--verbatim-module-syntax', '-'], source), kept);

  const elided = cli(['--no-verbatim-module-syntax', '-'], source);
  assert.equal(elided.status, 0, elided.stderr);
  assert.match(elided.stdout, /import \{\s*v\s*\} from "\.\/m"/);
  assert.doesNotMatch(elided.stdout, /\bT\b|\bU\b|\.\/n/);
});

test('the two flags exclude each other and need JavaScript emission', () => {
  const both = cli(['--verbatim-module-syntax', '--no-verbatim-module-syntax', '-'], 'let a = 1;');
  assert.deepEqual([both.status, both.stdout], [1, '']);
  assert.match(both.stderr, /exclude each other/);
  for (const flag of ['--verbatim-module-syntax', '--no-verbatim-module-syntax']) {
    const dts = cli(['--dts', flag, '-'], 'export const a: number = 1;');
    assert.deepEqual([dts.status, dts.stdout], [1, '']);
    assert.match(dts.stderr, /require JavaScript emission/);
  }
  assert.match(cli(['--strip', '--no-verbatim-module-syntax', '-'], 'let a = 1;').stderr, /transform mode/);
});

test('--help names the flags', () => {
  const { status, stdout } = cli(['--help']);
  assert.equal(status, 0);
  for (const flag of ['--verbatim-module-syntax', '--no-verbatim-module-syntax', '-V, --version', '-h, --help']) assert.ok(stdout.includes(flag), flag);
});

test('the declarations accept a boolean verbatimModuleSyntax and nothing else', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const [name, declaration] of [['probe.mts', './index.js'], ['probe.cts', './index.cjs']]) {
    const file = (root + name).replaceAll('\\', '/');
    const isProbe = (each: string) => each.replaceAll('\\', '/') === file;
    const text = `import type { CompileOptions } from ${JSON.stringify(declaration)};
      export const off: CompileOptions = { verbatimModuleSyntax: false };
      export const on: CompileOptions = { verbatimModuleSyntax: true };
      // @ts-expect-error a string is no boolean
      export const bad: CompileOptions = { verbatimModuleSyntax: 'no' };`;
    const options: ts.CompilerOptions = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, skipLibCheck: true, types: [] };
    const host = ts.createCompilerHost(options);
    const { getSourceFile, fileExists, readFile } = host;
    host.fileExists = (each) => isProbe(each) || fileExists(each);
    host.readFile = (each) => isProbe(each) ? text : readFile(each);
    host.getSourceFile = (each, ...rest) => isProbe(each) ? ts.createSourceFile(each, text, ts.ScriptTarget.ESNext) : getSourceFile(each, ...rest);
    const program = ts.createProgram([file], options, host);
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((each) => ts.flattenDiagnosticMessageText(each.messageText, '\n')), []);
  }
});
