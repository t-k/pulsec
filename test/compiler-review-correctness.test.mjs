import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { compile } from '../src/compiler.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');

// Execute compiled ESM code in-process by rewriting the react/jsx-runtime import (if any) and export declarations.
function evalModule(code) {
  const transformed = ts.transpileModule(code, {
    fileName: 'eval.js',
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
  const mod = { exports: {} };
  const fakeRequire = (spec) => {
    if (spec === 'react/jsx-runtime') {
      return {
        jsx: (type, props) => ({ kind: 'jsx', type, props }),
        jsxs: (type, props) => ({ kind: 'jsxs', type, props }),
        Fragment: Symbol.for('pulsec.Fragment'),
      };
    }
    throw new Error(`Unexpected require: ${spec}`);
  };
  new Function('exports', 'require', 'module', transformed)(mod.exports, fakeRequire, mod);
  return mod.exports;
}

function padSource(sizeKind, body) {
  if (sizeKind === 'short') return body;
  const targetLen = sizeKind === 'over_2k' ? 2400 : 9000;
  return `/*${'x'.repeat(targetLen)}*/\n${body}`;
}

function sourceForConstruct(construct) {
  switch (construct) {
    case 'enum_foreign_str':
      return `enum F {\n  A = "x"\n}\nexport enum E {\n  A = F.A\n}\n`;
    case 'enum_kw_unary':
      return `export enum E {\n  false = 7,\n  true = 8,\n  null = 9,\n  A = +false,\n  B = +true,\n  C = +null\n}\n`;
    case 'enum_const_expr':
      return `export enum E {\n  A = 1,\n  B = 2,\n  C = A | B,\n  D = "s"\n}\n`;
    case 'jsx_param_collision':
      return `export function view(_jsx: unknown) { return <div/>; }\n`;
    case 'jsx_destruct_collision':
      return `export function view({ _jsxs }: { _jsxs: number }) { return <div><span>{_jsxs}</span><span/></div>; }\n`;
    case 'jsx_import_collision':
      return `const _Fragment = 123;\nexport function view() { return <><span>{_Fragment}</span></>; }\n`;
    default:
      throw new Error(`Unknown construct: ${construct}`);
  }
}

// 20-row PICT table (91 pairs, 7 required seeds) covering FileType x InputSize x SourceMap x InputFormat x Construct.
const PICT_ROWS = [
  ['mts', 'short', false, 'string', 'enum_foreign_str'],
  ['ts', 'over_8k', false, 'string', 'enum_foreign_str'],
  ['ts', 'over_8k', false, 'buffer', 'enum_kw_unary'],
  ['tsx', 'over_8k', false, 'string', 'jsx_param_collision'],
  ['tsx', 'over_2k', false, 'buffer', 'jsx_destruct_collision'],
  ['tsx', 'short', true, 'string', 'jsx_import_collision'],
  ['ts', 'short', false, 'string', 'enum_const_expr'],
  ['mts', 'over_2k', true, 'buffer', 'enum_const_expr'],
  ['ts', 'short', true, 'string', 'enum_kw_unary'],
  ['tsx', 'over_2k', true, 'string', 'enum_kw_unary'],
  ['tsx', 'over_8k', true, 'buffer', 'jsx_import_collision'],
  ['tsx', 'short', true, 'buffer', 'jsx_param_collision'],
  ['tsx', 'short', true, 'string', 'jsx_destruct_collision'],
  ['tsx', 'over_2k', false, 'string', 'jsx_param_collision'],
  ['tsx', 'over_8k', true, 'buffer', 'jsx_destruct_collision'],
  ['tsx', 'over_8k', true, 'string', 'enum_const_expr'],
  ['tsx', 'over_2k', true, 'buffer', 'enum_foreign_str'],
  ['mts', 'over_8k', true, 'buffer', 'enum_kw_unary'],
  ['tsx', 'over_2k', false, 'string', 'jsx_import_collision'],
  ['ts', 'over_2k', true, 'string', 'enum_const_expr'],
];

test('P1#1 & P1#2 PICT cross-engine differential matrix: enum and JSX helper semantics match TypeScript across all paths', () => {
  for (const [fileType, inputSize, sourceMap, inputFormat, construct] of PICT_ROWS) {
    const raw = padSource(inputSize, sourceForConstruct(construct));
    const input = inputFormat === 'buffer' ? Buffer.from(raw, 'utf8') : raw;
    const file = `case.${fileType}`;
    const res = compile(input, { file, sourceMap, details: true });
    assert.equal(res.diagnostics.length, 0, `${construct} (${file}, ${inputSize}, map=${sourceMap}, ${inputFormat}) diagnostics: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(typeof res.code, 'string');
    assert.ok(res.details && typeof res.details.engine === 'string');

    const actual = evalModule(res.code);

    if (construct === 'enum_foreign_str') {
      assert.deepEqual(actual.E, { A: 'x' }, `No reverse mapping for string enum ref (${file}, ${inputSize}, engine=${res.details.engine})`);
    } else if (construct === 'enum_kw_unary') {
      assert.equal(actual.E.false, 7);
      assert.equal(actual.E.true, 8);
      assert.equal(actual.E.null, 9);
      assert.equal(actual.E.A, 0, `+false must be 0 (${file}, ${inputSize}, engine=${res.details.engine})`);
      assert.equal(actual.E.B, 1, `+true must be 1 (${file}, ${inputSize}, engine=${res.details.engine})`);
      assert.equal(actual.E.C, 0, `+null must be 0 (${file}, ${inputSize}, engine=${res.details.engine})`);
    } else if (construct === 'enum_const_expr') {
      assert.equal(actual.E.A, 1);
      assert.equal(actual.E.B, 2);
      assert.equal(actual.E.C, 3);
      assert.equal(actual.E[3], 'C');
      assert.equal(actual.E.D, 's');
      assert.equal(actual.E.s, undefined);
    } else if (construct === 'jsx_param_collision') {
      const out = actual.view(123);
      assert.equal(out.kind, 'jsx');
      assert.equal(out.type, 'div');
    } else if (construct === 'jsx_destruct_collision') {
      const out = actual.view({ _jsxs: 99 });
      assert.equal(out.kind, 'jsxs');
      assert.equal(out.type, 'div');
      assert.equal(out.props.children[0].props.children, 99);
    } else if (construct === 'jsx_import_collision') {
      const out = actual.view();
      assert.equal(out.type, Symbol.for('pulsec.Fragment'));
      assert.equal(out.props.children.props.children, 123);
    }
  }
});

test('P1#4 verify-pal.sh propagates F* failure, exits non-zero, and creates no .ok cache', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-verify-pal-test-'));
  try {
    const palRoot = path.join(tmp, 'pal');
    fs.mkdirSync(path.join(palRoot, 'pulse'), { recursive: true });
    const cacheDir = path.join(tmp, 'cache');

    const fakePal = path.join(tmp, 'fake-pal.sh');
    fs.writeFileSync(
      fakePal,
      `#!/bin/sh
set -eu
out=""
fns=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --only-function) fns="$fns $2"; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$out"
for fn in $fns; do
  printf 'module Func_%s\\n' "$fn" > "$out/Func_\${fn}.fst"
done
`,
      { mode: 0o755 }
    );

    const fakeFstar = path.join(tmp, 'fake-fstar.sh');
    fs.writeFileSync(
      fakeFstar,
      `#!/bin/sh
if [ "\${1:-}" = "--version" ]; then
  echo "F* fake 0.0.0"
  exit 0
fi
echo "FAKE_FSTAR_PROOF_FAILURE" >&2
exit 42
`,
      { mode: 0o755 }
    );

    const proc = spawnSync('sh', ['scripts/verify-pal.sh', '--no-cache'], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
      env: {
        ...process.env,
        PAL_EXE: fakePal,
        PAL_ROOT: palRoot,
        FSTAR_EXE: fakeFstar,
        PAL_CACHE_DIR: cacheDir,
      },
      encoding: 'utf8',
    });

    assert.notEqual(proc.status, 0, `verify-pal.sh must fail when F* exits 42; stdout=${proc.stdout}`);
    assert.match(proc.stdout + proc.stderr, /FAILED \(exit=42\)/);
    assert.match(proc.stdout + proc.stderr, /FAKE_FSTAR_PROOF_FAILURE/);
    const okFiles = fs.existsSync(cacheDir)
      ? fs.readdirSync(cacheDir).filter((f) => f.endsWith('.ok'))
      : [];
    assert.deepEqual(okFiles, [], 'No .ok stamp file may be created on F* failure');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Terra R2: enum members named NaN, Infinity, undefined resolve to prior members across all compile paths', () => {
  const body = [
    'export enum E {',
    '  NaN = 1,',
    '  B = NaN,',
    '  B2 = NaN + 10,',
    '  Infinity = 2,',
    '  C = Infinity,',
    '  C2 = Infinity * 3,',
    '  undefined = 3,',
    '  D = undefined,',
    '  D2 = undefined + 4,',
    '}',
  ].join('\n') + '\n';
  for (const [file, sizeKind, sourceMap] of [
    ['e.ts', 'short', false],
    ['e.mts', 'short', false],
    ['e.ts', 'over_8k', false],
    ['e.ts', 'over_8k', true],
  ]) {
    const src = padSource(sizeKind, body);
    const res = compile(src, { file, sourceMap, details: true });
    assert.equal(res.diagnostics.length, 0);
    const actual = evalModule(res.code);
    assert.equal(actual.E.B, 1, `B=NaN (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E.B2, 11, `B2=NaN+10 (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E.C, 2, `C=Infinity (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E.C2, 6, `C2=Infinity*3 (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E.D, 3, `D=undefined (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E.D2, 7, `D2=undefined+4 (${file}, ${sizeKind}, engine=${res.details.engine})`);
  }
});


test('Terra R3: mixed numeric and + string enum expressions match TypeScript across all compile paths', () => {
  const body = [
    'enum F { A = 2, B = "x", C = "3" }',
    'export enum E {',
    '  X = F.A - 1 + F.B,',
    '  Y = F.A + F.C - 1,',
    '}',
  ].join('\n') + '\n';
  for (const [file, sizeKind, sourceMap] of [
    ['e.ts', 'short', false],
    ['e.mts', 'short', false],
    ['e.ts', 'over_8k', false],
    ['e.ts', 'over_8k', true],
  ]) {
    const src = padSource(sizeKind, body);
    const res = compile(src, { file, sourceMap, details: true });
    assert.equal(res.diagnostics.length, 0);
    const actual = evalModule(res.code);
    const tsOut = ts.transpileModule(src, {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    }).outputText;
    const expected = evalModule(tsOut);
    assert.deepEqual(actual.E, expected.E, `Mismatch on (${file}, ${sizeKind}, map=${sourceMap}, engine=${res.details.engine})`);
  }
});


test('Sol R1 #1: enum fast-strip declines self-qualified E.A / f(E) so constant folding matches TypeScript', () => {
  const body = [
    'function f(o: { A: number }) { o.A = 9; return 0; }',
    'export enum E { A = 2, B = f(E) - 0, C = E.A - 1 }',
  ].join('\n') + '\n';
  for (const [file, sizeKind, sourceMap] of [
    ['e.mts', 'short', false],
    ['e.ts', 'over_8k', false],
    ['e.ts', 'over_8k', true],
  ]) {
    const src = padSource(sizeKind, body);
    const res = compile(src, { file, sourceMap, details: true });
    assert.equal(res.diagnostics.length, 0);
    const actual = evalModule(res.code);
    assert.equal(actual.E.C, 1, `E.C must be 1 (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E[1], 'C', `E[1] must be "C" (${file}, ${sizeKind}, engine=${res.details.engine})`);
    assert.equal(actual.E[8], undefined);
  }
});

test('Sol R1 #8: verify-pal.sh fails non-zero and creates no .ok cache when CC_PRE preprocessing fails', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-verify-pal-cc-test-'));
  try {
    const palRoot = path.join(tmp, 'pal');
    fs.mkdirSync(path.join(palRoot, 'pulse'), { recursive: true });
    const cacheDir = path.join(tmp, 'cache');

    const fakePal = path.join(tmp, 'fake-pal.sh');
    fs.writeFileSync(fakePal, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const fakeFstar = path.join(tmp, 'fake-fstar.sh');
    fs.writeFileSync(fakeFstar, '#!/bin/sh\necho "F* fake"\nexit 0\n', { mode: 0o755 });
    const fakeCc = path.join(tmp, 'fake-cc.sh');
    fs.writeFileSync(fakeCc, '#!/bin/sh\necho "FAKE_PREPROCESS_ERROR" >&2\nexit 17\n', { mode: 0o755 });

    const proc = spawnSync('sh', ['scripts/verify-pal.sh', '--no-cache'], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
      env: {
        ...process.env,
        PAL_EXE: fakePal,
        PAL_ROOT: palRoot,
        FSTAR_EXE: fakeFstar,
        CC_PRE: fakeCc,
        PAL_CACHE_DIR: cacheDir,
      },
      encoding: 'utf8',
    });

    assert.notEqual(proc.status, 0, `verify-pal.sh must fail when CC_PRE fails; stdout=${proc.stdout}`);
    assert.match(proc.stdout + proc.stderr, /FAILED \(preprocess exit=17\)/);
    assert.match(proc.stdout + proc.stderr, /FAKE_PREPROCESS_ERROR/);
    const okFiles = fs.existsSync(cacheDir)
      ? fs.readdirSync(cacheDir).filter((f) => f.endsWith('.ok'))
      : [];
    assert.deepEqual(okFiles, [], 'No .ok stamp file may be created when preprocessing fails');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
