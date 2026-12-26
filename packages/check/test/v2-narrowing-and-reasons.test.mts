import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const checkBin = path.join(rootDir, 'packages/check/build/pulsec-check-c');
const skipIfNoBin = !fs.existsSync(checkBin) ? 'pulsec-check-c binary not built' : false;

function makeTempProject(t, tsconfig, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-check-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

const baseConfig = {
  compilerOptions: {
    strict: true,
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    noEmit: true,
    lib: ['ES2023', 'DOM'],
    types: [],
  },
  include: ['*.ts'],
};

test('v2 narrows literal equality, disjunction, type predicates, and nullable object literals', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, resolveJsonModule: true },
  }, {
    'a.ts': [
      'export const one = (v: string | null): "a" | null => (v === "a" ? v : null);',
      'export const two = (v: string | null): "a" | "b" => (v === "a" || v === "b" ? v : "a");',
      'function isP(v: string | null): v is "a" | "b" { return v === "a" || v === "b"; }',
      'export const three = (v: string | null): "a" | "b" => (isP(v) ? v : "a");',
      'export const four = (cond: boolean, goKeys: Record<string, string>, k: string): { kind: "go"; href: string } | null => {',
      '  const href = cond ? goKeys[k] : undefined;',
      '  return href === undefined ? null : { kind: "go", href };',
      '};',
      'export function five(xs: number[]): number {',
      '  let split = undefined;',
      '  let i = -1;',
      '  if (xs.length > 0) split = i;',
      '  for (let i = 0; i < xs.length; i++) {',
      '    if (split !== undefined) return split + i;',
      '  }',
      '  return i;',
      '}',
    ].join('\n') + '\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
});

test('v2 still reports TS2322 when narrowed literal does not match target', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, baseConfig, {
    'bad.ts': 'export const bad = (v: string | null): "a" | null => (v === "b" ? v : null);\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  assert.match(res.stdout, /TS2322/);
});

test('v2 reports exact unsupported tsconfig option name and value', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, noPropertyAccessFromIndexSignature: true },
  }, {
    'a.ts': 'export const x: number = 1;\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /unsupported compilerOptions\.noPropertyAccessFromIndexSignature=true/);
});

test('v2 reports offending filename and byte offset on raw NUL byte in source', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, baseConfig, {
    'nul.ts': Buffer.from('export const a = /[\x00]/;\n'),
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /nul\.ts: raw NUL byte at offset 19/);
});

test('v2 handles async ternary return, narrowed function-union reassignment, and instanceof call ternary (hono & superjson regressions)', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, baseConfig, {
    'regressions.ts': [
      '// 1. hono/body-limit: async function returning conditional Promise<Response | void>',
      'export async function asyncTernary(flag: boolean, onError: () => Promise<Response> | Response, next: () => Promise<void>): Promise<Response | void> {',
      '  return flag ? onError() : next();',
      '}',
      '// 2. hono/jsx-renderer: reassigning narrowed conditional preserves narrower union & non-guard typeof property access',
      'type Opts = { docType?: string | boolean };',
      'export function narrowReassign(opts?: Opts | (() => Opts)): string | boolean | undefined {',
      '  opts = typeof opts === "function" ? opts() : opts;',
      '  return typeof opts?.docType === "string" ? opts.docType : opts?.docType === false ? "" : "<!DOCTYPE html>";',
      '}',
      '// 3. superjson/plainer: arrow with union return type returning instanceof call ternary',
      'class Pending { value = 1; }',
      'type Tree = Record<string, number> | undefined;',
      'function materialize(_p: Pending, out: Record<string, number>): Record<string, number> { return out; }',
      'export const toRecord = (a: Tree | Pending): Tree => (a instanceof Pending ? materialize(a, {}) : a);',
    ].join('\n') + '\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
});

test('v2 accepts jsx: "preserve" and jsxImportSource, checks .tsx logic and Solid JSX, and soundly declines unknown jsxImportSource', { skip: skipIfNoBin }, (t) => {
  const jsxConfig = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, jsx: 'preserve', jsxImportSource: 'solid-js' },
    include: ['*.ts', '*.tsx'],
  };
  const okDir = makeTempProject(t, jsxConfig, {
    'util.ts': 'export const add = (a: number, b: number): number => a + b;\n',
    'view.tsx': 'import { add } from "./util";\nexport const total: number = add(1, 2);\n',
  });
  const okRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(okDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);

  const badDir = makeTempProject(t, jsxConfig, {
    'bad.tsx': 'export const wrong: number = "not-a-number";\n',
  });
  const badRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(badRes.status, 1, `expected exit 1, got ${badRes.status}\nstdout: ${badRes.stdout}\nstderr: ${badRes.stderr}`);
  assert.match(badRes.stdout, /TS2322/);

  const unknownJsxDir = makeTempProject(t, {
    ...jsxConfig,
    compilerOptions: { ...jsxConfig.compilerOptions, jsxImportSource: 'unknown-jsx' },
  }, {
    'elem.tsx': 'export const view = <div>hello</div>;\n',
  });
  const unknownJsxRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(unknownJsxDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(unknownJsxRes.status, 2, `expected exit 2, got ${unknownJsxRes.status}\nstdout: ${unknownJsxRes.stdout}\nstderr: ${unknownJsxRes.stderr}`);
  assert.match(unknownJsxRes.stderr, /unsupported check \(/);
});

test('v2 collects all unsupported compilerOptions and prints project-level decline once', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, {
    ...baseConfig,
    compilerOptions: {
      ...baseConfig.compilerOptions,
      noPropertyAccessFromIndexSignature: true,
      noImplicitAny: false,
    },
  }, {
    'a.ts': 'export const a: number = 1;\n',
    'b.ts': 'export const b: number = 2;\n',
    'c.ts': 'export const c: number = 3;\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  const lines = res.stderr.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `expected single project-level decline line, got ${lines.length}:\n${res.stderr}`);
  assert.match(lines[0], /unsupported compilerOptions: noPropertyAccessFromIndexSignature=true, noImplicitAny=false/);
  assert.match(lines[0], /3 files skipped/);
});

test('pulsec-check-c lint reports decline reason on unsupported files', { skip: skipIfNoBin }, (t) => {
  const opaqueDir = makeTempProject(t, baseConfig, {
    'a.ts': 'opaque();\n',
  });
  const opaqueRes = spawnSync(checkBin, ['lint', '-p', path.join(opaqueDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(opaqueRes.status, 2);
  assert.match(opaqueRes.stderr, /a\.ts: unsupported lint \(.+\)/);

  const unresolvedDir = makeTempProject(t, baseConfig, {
    'b.ts': 'import { task } from "missing-pkg";\ntask();\n',
  });
  const unresolvedRes = spawnSync(checkBin, ['lint', '-p', path.join(unresolvedDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(unresolvedRes.status, 2);
  assert.match(unresolvedRes.stderr, /b\.ts: unsupported lint \(.*unresolved import 'missing-pkg'\)/);
});

test('PULSEC_NATIVE_STATS=1 with --json includes DeclineReasons on stderr for config and file declines', { skip: skipIfNoBin }, (t) => {
  const cfgDir = makeTempProject(t, {
    ...baseConfig,
    compilerOptions: {
      ...baseConfig.compilerOptions,
      noPropertyAccessFromIndexSignature: true,
      types: ['vite/client', 'node'],
    },
  }, {
    'a.ts': 'export const a: number = 1;\n',
  });
  const cfgRes = spawnSync(checkBin, ['check', '-p', path.join(cfgDir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(cfgRes.status, 2);
  assert.deepEqual(JSON.parse(cfgRes.stdout), []);
  const cfgStats = JSON.parse(cfgRes.stderr);
  assert.equal(cfgStats.Unsupported, 1);
  assert.ok(Array.isArray(cfgStats.DeclineReasons) && cfgStats.DeclineReasons.length === 1);
  assert.match(cfgStats.DeclineReasons[0], /noPropertyAccessFromIndexSignature=true/);
  assert.match(cfgStats.DeclineReasons[0], /unresolved compilerOptions\.types entry 'vite\/client'/);

  const fileDir = makeTempProject(t, {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, jsx: 'preserve', jsxImportSource: 'unknown-jsx' },
    include: ['*.tsx'],
  }, {
    'elem.tsx': 'export const view = <div>hello</div>;\n',
  });
  const fileRes = spawnSync(checkBin, ['check', '-p', path.join(fileDir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(fileRes.status, 2);
  const fileStats = JSON.parse(fileRes.stderr);
  assert.equal(fileStats.Unsupported, 1);
  assert.ok(Array.isArray(fileStats.DeclineReasons) && fileStats.DeclineReasons.length === 1);
  assert.match(fileStats.DeclineReasons[0], /elem\.tsx:1:21/);

  const cleanDir = makeTempProject(t, baseConfig, {
    'ok.ts': 'export const ok: number = 1;\n',
  });
  const cleanRes = spawnSync(checkBin, ['check', '-p', path.join(cleanDir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(cleanRes.status, 0);
  const cleanStats = JSON.parse(cleanRes.stderr);
  assert.equal(cleanStats.Unsupported, 0);
  assert.equal(cleanStats.DeclineReasons, undefined);
});

test('v2 enforces noFallthroughCasesInSwitch (TS7029) soundly', { skip: skipIfNoBin }, (t) => {
  const switchConfig = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, noFallthroughCasesInSwitch: true },
  };
  const okDir = makeTempProject(t, switchConfig, {
    'ok.ts': [
      'export function good(x: number, b: boolean): number {',
      '  let y = 0;',
      '  switch (x) {',
      '    case 1:',
      '    case 2:',
      '      return 1;',
      '    case 3:',
      '      if (b) return 2;',
      '      else throw new Error("e");',
      '    case 4: {',
      '      break;',
      '    }',
      '    default:',
      '      y = 3;',
      '  }',
      '  for (let i = 0; i < 2; i++) {',
      '    switch (x) {',
      '      case 1: continue;',
      '      case 2: y = 2;',
      '    }',
      '  }',
      '  return y;',
      '}',
    ].join('\n') + '\n',
  });
  const okRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(okDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);

  const badDir = makeTempProject(t, switchConfig, {
    'bad.ts': [
      'export function bad(x: number, b: boolean): number {',
      '  let y = 0;',
      '  switch (x) {',
      '    case 1:',
      '      y = 1;',
      '    case 2:',
      '      if (b) return 2;',
      '    case 3:;',
      '    case 4: {}',
      '    default:',
      '      return y;',
      '  }',
      '}',
      'export function defaultFirst(x: number): number {',
      '  let y = 0;',
      '  switch (x) {',
      '    default:',
      '      y = 1;',
      '    case 1:',
      '      return y;',
      '  }',
      '}',
    ].join('\n') + '\n',
  });
  const badRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(badRes.status, 1, `expected exit 1, got ${badRes.status}\nstdout: ${badRes.stdout}\nstderr: ${badRes.stderr}`);
  const diags = JSON.parse(badRes.stdout);
  assert.deepEqual(
    diags.map((d) => [d.line, d.column, d.code, d.message]),
    [
      [4, 5, 7029, 'Fallthrough case in switch.'],
      [6, 5, 7029, 'Fallthrough case in switch.'],
      [8, 5, 7029, 'Fallthrough case in switch.'],
      [9, 5, 7029, 'Fallthrough case in switch.'],
      [17, 5, 7029, 'Fallthrough case in switch.'],
    ],
  );

  const defaultFallthroughDir = makeTempProject(t, baseConfig, {
    'fall.ts': [
      'export function defaultFallthrough(x: number): 1 {',
      '  switch (x) {',
      '    default:',
      '      x + 1;',
      '    case 1:',
      '      return x;',
      '  }',
      '}',
    ].join('\n') + '\n',
  });
  const defaultFallRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(defaultFallthroughDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(defaultFallRes.status, 1, `expected exit 1, got ${defaultFallRes.status}\nstdout: ${defaultFallRes.stdout}\nstderr: ${defaultFallRes.stderr}`);
  assert.ok(JSON.parse(defaultFallRes.stdout).some((d: { code: number }) => d.code === 2322), `expected TS2322: ${defaultFallRes.stdout}`);

  const offDir = makeTempProject(t, baseConfig, {
    'off.ts': [
      'export function allowed(x: number): number {',
      '  let y = 0;',
      '  switch (x) {',
      '    case 1:',
      '      y = 1;',
      '    case 2:',
      '      return y + 2;',
      '    default:',
      '      return y;',
      '  }',
      '}',
    ].join('\n') + '\n',
  });
  const offRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(offDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(offRes.status, 0, `expected exit 0, got ${offRes.status}\nstdout: ${offRes.stdout}\nstderr: ${offRes.stderr}`);
});


test('v2 does not treat loop break inside nested switch as switch break (no spurious TS7029/TS2366)', { skip: skipIfNoBin }, (t) => {
  const switchConfig = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, noFallthroughCasesInSwitch: true },
  };
  const dir = makeTempProject(t, switchConfig, {
    'nested.ts': [
      'export function loopBreakInNestedSwitch(x: number, y: number, xs: number[]): number {',
      '  switch (x) {',
      '    case 1:',
      '      switch (y) {',
      '        case 10:',
      '          for (const n of xs) {',
      '            if (n > 0) break;',
      '          }',
      '          return 10;',
      '        default:',
      '          return 20;',
      '      }',
      '    case 2:',
      '      for (let i = 0; i < xs.length; i++) {',
      '        if (xs[i] === 0) break;',
      '      }',
      '      return 2;',
      '    default:',
      '      return 3;',
      '  }',
      '}',
    ].join('\n') + '\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  assert.deepEqual(JSON.parse(res.stdout), []);
});

test('v2 enforces noUncheckedIndexedAccess with tsc parity', { skip: skipIfNoBin }, (t) => {
  const onConfig = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, noUncheckedIndexedAccess: true },
  };
  const okDir = makeTempProject(t, onConfig, {
    'ok.ts': [
      'export function arrOk(xs: number[], i: number): number | undefined { return xs[i]; }',
      'export function arrLitOk(xs: number[]): number | undefined { return xs[0]; }',
      'export function arrNarrow(xs: number[], i: number): number { const v = xs[i]; return v === undefined ? 0 : v; }',
      'export function arrWrite(xs: number[], i: number): void { xs[i] = 42; }',
      'export function tup0(t: [string, number]): string { return t[0]; }',
      'export function tup1(t: [string, number]): number { return t[1]; }',
      'export function tupDyn(t: [string, number], i: number): string | number | undefined { return t[i]; }',
      'export function tupRest0(t: [string, ...number[]]): string { return t[0]; }',
      'export function tupRest1(t: [string, ...number[]]): number | undefined { return t[1]; }',
      'export function recOk(r: Record<string, number>, k: string): number | undefined { return r[k]; }',
      'export function recWrite(r: Record<string, number>, k: string): void { r[k] = 1; }',
      'export function recKnown(r: { a: number; [k: string]: number }): number { return r["a"]; }',
      'export function recUnknown(r: { a: number; [k: string]: number }): number | undefined { return r["b"]; }',
      'export function strOk(s: string, i: number): string | undefined { return s[i]; }',
      'export function numIdx(r: { [k: number]: boolean }, i: number): boolean | undefined { return r[i]; }',
    ].join('\n') + '\n',
  });
  const okRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(okDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);

  const badDir = makeTempProject(t, onConfig, {
    'bad.ts': [
      'export function badArr(xs: number[], i: number): number { return xs[i]; }',
      'export function badArrLit(xs: number[]): number { return xs[0]; }',
      'export function badRec(r: Record<string, number>, k: string): number { return r[k]; }',
      'export function badRecLit(r: { a: number; [k: string]: number }): number { return r["b"]; }',
      'export function badTupDyn(t: [string, number], i: number): string | number { return t[i]; }',
      'export function badTupRest(t: [string, ...number[]]): number { return t[1]; }',
      'export function badStr(s: string, i: number): string { return s[i]; }',
      'export function badNumIdx(r: { [k: number]: boolean }, i: number): boolean { return r[i]; }',
      'export function badArrWrite(xs: number[], i: number): void { xs[i] = undefined; }',
      'export function badRecWrite(r: Record<string, number>, k: string): void { r[k] = undefined; }',
    ].join('\n') + '\n',
  });
  const badRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(badRes.status, 1, `expected exit 1, got ${badRes.status}\nstdout: ${badRes.stdout}\nstderr: ${badRes.stderr}`);
  const badDiags = JSON.parse(badRes.stdout);
  assert.deepEqual(
    badDiags.map((d) => [d.line, d.code]),
    [
      [1, 2322],
      [2, 2322],
      [3, 2322],
      [4, 2322],
      [5, 2322],
      [6, 2322],
      [7, 2322],
      [8, 2322],
      [9, 2322],
      [10, 2322],
    ],
  );

  // When flag is false, unchecked indexing returns exact element types (matching tsc).
  const offDir = makeTempProject(t, baseConfig, {
    'off.ts': [
      'export function arr(xs: number[], i: number): number { return xs[i]; }',
      'export function rec(r: Record<string, number>, k: string): number { return r[k]; }',
      'export function str(s: string, i: number): string { return s[i]; }',
    ].join('\n') + '\n',
  });
  const offRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(offDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(offRes.status, 0, `expected exit 0, got ${offRes.status}\nstdout: ${offRes.stdout}\nstderr: ${offRes.stderr}`);
});


test('v2 enforces exactOptionalPropertyTypes with tsc parity', { skip: skipIfNoBin }, (t) => {
  const onConfig = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, exactOptionalPropertyTypes: true },
  };
  const okDir = makeTempProject(t, onConfig, {
    'ok.ts': [
      'type Opt = { p?: number; q?: number | undefined };',
      'export const o1: Opt = {};',
      'export const o2: Opt = { p: 1 };',
      'export const o3: Opt = { q: undefined };',
      'export const o4: Opt = { p: 2, q: undefined };',
      'export function read(o: Opt): number | undefined { return o.p; }',
      'export function write(o: Opt): void { o.p = 3; o.q = undefined; }',
      'export const widen: { p?: number | undefined } = ({} as Opt);',
    ].join('\n') + '\n',
  });
  const okRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(okDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);

  const badDir = makeTempProject(t, onConfig, {
    'bad.ts': [
      'type Opt = { p?: number; q?: number | undefined };',
      'export const b1: Opt = { p: undefined };',
      'export function b2(o: Opt): void { o.p = undefined; }',
      'export function b3(flag: boolean): Opt { return { p: flag ? 1 : undefined }; }',
      'export const b4: Opt = { p: "wrong" };',
      'export function b5(u: { p?: number | undefined }): Opt { return u; }',
      'export function b6(r: { p: number | undefined }): Opt { return r; }',
    ].join('\n') + '\n',
  });
  const badRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(badRes.status, 1, `expected exit 1, got ${badRes.status}\nstdout: ${badRes.stdout}\nstderr: ${badRes.stderr}`);
  const badDiags = JSON.parse(badRes.stdout);
  assert.deepEqual(
    badDiags.map((d) => [d.line, d.code]),
    [
      [2, 2375],
      [3, 2412],
      [4, 2375],
      [5, 2322],
      [6, 2322],
      [7, 2322],
    ],
  );

  // When flag is false, explicit undefined is allowed on optional properties.
  const offDir = makeTempProject(t, baseConfig, {
    'off.ts': [
      'type Opt = { p?: number };',
      'export const o1: Opt = { p: undefined };',
      'export function o2(o: Opt): void { o.p = undefined; }',
    ].join('\n') + '\n',
  });
  const offRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(offDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(offRes.status, 0, `expected exit 0, got ${offRes.status}\nstdout: ${offRes.stdout}\nstderr: ${offRes.stderr}`);
});

test('v2 resolves compilerOptions.types ambient declarations and declines unknown or unsupported entries', { skip: skipIfNoBin }, (t) => {
  const mockNode = {
    'node_modules/@types/node/index.d.ts': '/// <reference path="async_hooks.d.ts" />\n',
    'node_modules/@types/node/async_hooks.d.ts': [
      'declare module "async_hooks" {',
      '  class AsyncLocalStorage<T> {',
      '    getStore(): T | undefined;',
      '    run<R>(store: T, callback: () => R): R;',
      '  }',
      '}',
      'declare module "node:async_hooks" {',
      '  export * from "async_hooks";',
      '}',
    ].join('\n') + '\n',
  };
  const typesCfg = (types) => ({
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, skipLibCheck: true, types },
  });

  // types: ["node"]
  const nodeDir = makeTempProject(t, typesCfg(['node']), {
    ...mockNode,
    'a.ts': 'import { AsyncLocalStorage } from "node:async_hooks";\nexport const als = new AsyncLocalStorage<string>();\n',
  });
  const nodeRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(nodeDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(nodeRes.status, 0, `expected exit 0, got ${nodeRes.status}\nstdout: ${nodeRes.stdout}\nstderr: ${nodeRes.stderr}`);

  // types: ["vite/client", "node"] with clean ambient declarations (positive)
  const okDir = makeTempProject(t, typesCfg(['vite/client', 'node']), {
    ...mockNode,
    'node_modules/vite/client.d.ts': 'declare const __APP_VERSION__: string;\n',
    'a.ts': [
      'import { AsyncLocalStorage } from "node:async_hooks";',
      'export const als = new AsyncLocalStorage<number>();',
      'export const ver: string = __APP_VERSION__;',
    ].join('\n') + '\n',
  });
  const okRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(okDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);

  // types: ["vite/client", "node"] type error against loaded ambient declaration (negative)
  const badDir = makeTempProject(t, typesCfg(['vite/client', 'node']), {
    ...mockNode,
    'node_modules/vite/client.d.ts': 'declare const __APP_VERSION__: string;\n',
    'a.ts': 'export const ver: number = __APP_VERSION__;\n',
  });
  const badRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(badRes.status, 1, `expected exit 1, got ${badRes.status}\nstdout: ${badRes.stdout}\nstderr: ${badRes.stderr}`);
  assert.deepEqual(JSON.parse(badRes.stdout).map((d) => [d.line, d.code]), [[1, 2322]]);

  // types: ["vite/client"] with unsupported ambient syntax declines soundly
  const unsupDir = makeTempProject(t, typesCfg(['vite/client']), {
    'node_modules/vite/client.d.ts': 'declare module "**.css" {}\n',
    'a.ts': 'export const ok: number = 1;\n',
  });
  const unsupRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(unsupDir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(unsupRes.status, 2);
  const unsupStats = JSON.parse(unsupRes.stderr);
  assert.match(unsupStats.DeclineReasons[0], /client\.d\.ts/);

  // types: ["missing-pkg"] declines with the exact unresolved package name
  const missDir = makeTempProject(t, typesCfg(['missing-pkg']), {
    'a.ts': 'export const ok: number = 1;\n',
  });
  const missRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(missDir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(missRes.status, 2);
  const missStats = JSON.parse(missRes.stderr);
  assert.match(missStats.DeclineReasons[0], /missing-pkg/);

  // path traversal in types entry is rejected
  const travDir = makeTempProject(t, typesCfg(['../evil']), {
    'a.ts': 'export const ok: number = 1;\n',
  });
  const travRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(travDir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(travRes.status, 2);
  assert.match(JSON.parse(travRes.stderr).DeclineReasons[0], /\.\.\/evil/);
});

test('v2 resolves types: ["node"] through a pnpm symlink and in either module spelling', { skip: skipIfNoBin }, (t) => {
  const storage = [
    '  class AsyncLocalStorage<T> {',
    '    getStore(): T | undefined;',
    '    run<R>(store: T, callback: () => R): R;',
    '  }',
  ];
  const asyncHooks = (primary, alias) => [
    `declare module "${primary}" {`, ...storage, '}',
    `declare module "${alias}" {`, `  export * from "${primary}";`, '}',
  ].join('\n') + '\n';
  const pathDecl = (primary, alias) => [
    `declare module "${primary}" {`,
    '  namespace path {',
    '    interface PlatformPath {',
    '      resolve(...paths: string[]): string;',
    '    }',
    '  }',
    '  const path: path.PlatformPath;',
    '  export = path;',
    '}',
    `declare module "${alias}" {`, `  import path = require("${primary}");`, '  export = path;', '}',
  ].join('\n') + '\n';
  const store = 'node_modules/.pnpm/@types+node@26.4.0/node_modules';
  const run = ({ primary = 'async_hooks', alias = 'node:async_hooks', pathNames = ['path', 'node:path'], manifest = false, undici = true, body }) => {
    const dir = makeTempProject(t, {
      ...baseConfig,
      compilerOptions: { ...baseConfig.compilerOptions, skipLibCheck: true, types: ['node'] },
    }, {
      [`${store}/@types/node/index.d.ts`]: [
        '/// <reference path="web-globals/fetch.d.ts" />',
        '/// <reference path="async_hooks.d.ts" />',
        '/// <reference path="path.d.ts" />',
      ].join('\n') + '\n',
      [`${store}/@types/node/async_hooks.d.ts`]: asyncHooks(primary, alias),
      [`${store}/@types/node/path.d.ts`]: pathDecl(pathNames[0], pathNames[1]),
      ...(manifest ? { [`${store}/@types/node/package.json`]: '{"name":"@types/node","types":"index.d.ts"}\n' } : {}),
      ...(undici ? { [`${store}/undici-types/index.d.ts`]: 'export {};\n' } : {}),
      'a.ts': body,
    });
    const link = path.join(dir, 'node_modules/@types/node');
    const target = path.join(dir, store, '@types/node');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    // Windowsのjunctionは絶対パスを要する。それ以外はpnpmと同じ相対リンクにする。
    if (process.platform === 'win32') fs.symlinkSync(target, link, 'junction');
    else fs.symlinkSync(path.relative(path.dirname(link), target), link, 'dir');
    return spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json'), '--json'], {
      encoding: 'utf8',
      env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
    });
  };
  const body = [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    'import { resolve } from "node:path";',
    'export const als = new AsyncLocalStorage<string>();',
    'export const root: string = resolve("a", "b");',
  ].join('\n') + '\n';
  const flipped = { primary: 'node:async_hooks', alias: 'async_hooks', pathNames: ['node:path', 'path'] };

  // package.jsonの有無で、宣言ファイルの探し方がrealpath済みかどうかが変わる。
  for (const options of [{}, { manifest: true }, flipped, { ...flipped, manifest: true }]) {
    const ok = run({ ...options, body });
    assert.equal(ok.status, 0, `${JSON.stringify(options)}\nstdout: ${ok.stdout}\nstderr: ${ok.stderr}`);
    assert.doesNotMatch(ok.stderr, /unsupported compilerOptions\.types entry/);

    const bad = run({ ...options, body: body.replace('root: string', 'root: number') });
    assert.equal(bad.status, 1, `${JSON.stringify(options)}\nstdout: ${bad.stdout}\nstderr: ${bad.stderr}`);
    assert.deepEqual(JSON.parse(bad.stdout).map((d) => [d.line, d.code]), [[4, 2322]]);
  }

  // undici-typesがどこにもない場合と、再エクスポート先が食い違う場合は、これまでどおり辞退する。
  for (const options of [{ undici: false }, { primary: 'async_hooks', alias: 'async_hooks' }]) {
    const declined = run({ ...options, body });
    assert.equal(declined.status, 2, `${JSON.stringify(options)}\nstdout: ${declined.stdout}\nstderr: ${declined.stderr}`);
    assert.match(JSON.parse(declined.stderr).DeclineReasons[0], /unsupported compilerOptions\.types entry 'node'/);
  }
});

test('v2 typechecks .tsx elements, attributes, children, fragments, and component props under solid-js jsx: preserve', { skip: skipIfNoBin }, (t) => {
  const solidCfg = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, jsx: 'preserve', jsxImportSource: 'solid-js' },
    include: ['*.ts', '*.tsx'],
  };
  const jsxDecl = [
    'declare namespace JSX {',
    '  interface Element {}',
    '  interface IntrinsicElements {',
    '    div: { id?: string; class?: string; children?: JSX.Element | JSX.Element[] };',
    '    span: { class?: string; children?: JSX.Element | string | number };',
    '    button: { type?: string; onClick?: (e: Event) => void; children?: JSX.Element | string };',
    '  }',
    '}',
  ].join('\n') + '\n';
  const okDir = makeTempProject(t, solidCfg, {
    'HeaderClock.tsx': jsxDecl + [
      'function Badge(props: { label: string; active?: boolean }) {',
      '  return <span class={props.active ? "on" : "off"}>{props.label}</span>;',
      '}',
      'export function HeaderClock(props: { time: string; onReset: () => void }) {',
      '  return (',
      '    <>',
      '      <div class="clock">',
      '        <Badge label={props.time} active />',
      '        <button type="button" onClick={() => props.onReset()}>Reset</button>',
      '        <button type="button" onClick={(e) => e.preventDefault()}>Stop</button>',
      '      </div>',
      '    </>',
      '  );',
      '}',
    ].join('\n') + '\n',
  });
  const okRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(okDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, `expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);

  const badDir = makeTempProject(t, solidCfg, {
    'bad.tsx': jsxDecl + [
      'function Badge(props: { label: string; count: number }) {',
      '  return <span>{props.label}</span>;',
      '}',
      'export const badProp = <Badge label={123} count={1} />;',
      'export const badInFragment = <><Badge label="ok" count="nope" /></>;',
      'export const badAssign: number = <div>hello</div>;',
    ].join('\n') + '\n',
  });
  const badRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(badRes.status, 1, `expected exit 1, got ${badRes.status}\nstdout: ${badRes.stdout}\nstderr: ${badRes.stderr}`);
  const diags = JSON.parse(badRes.stdout);
  assert.deepEqual(
    diags.map((d) => [d.line, d.code]),
    [
      [12, 2322],
      [13, 2322],
      [14, 2322],
    ],
  );

  // Unknown and missing required props produce assignment diagnostics.
  const unknownPropDir = makeTempProject(t, solidCfg, {
    'u.tsx': jsxDecl + [
      'function Badge(props: { label: string }) { return <span>{props.label}</span>; }',
      'export const v = <Badge label="ok" extra={1} />;',
    ].join('\n') + '\n',
  });
  const unknownPropRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(unknownPropDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(unknownPropRes.status, 1);
  assert.match(unknownPropRes.stdout, /TS2322/);

  const missingPropDir = makeTempProject(t, solidCfg, {
    'm.tsx': jsxDecl + [
      'function Badge(props: { label: string }) { return <span>{props.label}</span>; }',
      'export const v = <Badge />;',
    ].join('\n') + '\n',
  });
  const missingPropRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(missingPropDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(missingPropRes.status, 1);
  assert.match(missingPropRes.stdout, /TS2741/);

  // Undeclared component declines soundly.
  const missingCompDir = makeTempProject(t, solidCfg, {
    'c.tsx': 'export const v = <NoSuchComp />;\n',
  });
  const missingCompRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(missingCompDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(missingCompRes.status, 2);
});

test('v2 soundness and security regressions for EOPT, NUIA, types, and solid-js JSX', { skip: skipIfNoBin }, (t) => {
  // EOPT: generic Box<string> vs Box<string | undefined>, bracket write, Required<T>, class optional, mapped literal union, intersection, record-to-index
  const eoptCfg = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, exactOptionalPropertyTypes: true },
  };
  const eoptOkDir = makeTempProject(t, eoptCfg, {
    'ok.ts': [
      'type Box<T> = { value?: T };',
      'export const b1: Box<string> = { value: "hi" };',
      'export const b2: Box<string | undefined> = { value: undefined };',
      'export function req(x: Required<Box<string>>): string { return x.value; }',
      'export const recOk: Record<string, number> = ({} as { a?: number });',
      'class OptCls { x?: number; }',
      'export function readCls(c: OptCls): number | undefined { return c.x; }',
      'export function writeClsOk(c: OptCls): void { c.x = 1; }',
    ].join('\n') + '\n',
  });
  const eoptOk = spawnSync(checkBin, ['check', '--v2', '-p', path.join(eoptOkDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(eoptOk.status, 0, `eoptOk failed: ${eoptOk.status}\nstdout: ${eoptOk.stdout}\nstderr: ${eoptOk.stderr}`);

  const eoptBadDir = makeTempProject(t, eoptCfg, {
    'bad.ts': [
      'type Box<T> = { value?: T };',
      'export const b1: Box<string> = { value: undefined };',
      'export function bw(o: { a?: number }): void { o["a"] = undefined; }',
      'class OptCls { x?: number; }',
      'export function writeClsBad(c: OptCls): void { c.x = undefined; }',
      'type MappedLit = { [K in "a" | "b"]?: number };',
      'export const mBad: MappedLit = { a: undefined };',
      'export function interBad(u: { x: number; a?: number | undefined }): { x: number } & { a?: number } { return u; }',
    ].join('\n') + '\n',
  });
  const eoptBad = spawnSync(checkBin, ['check', '--v2', '-p', path.join(eoptBadDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(eoptBad.status, 1, `eoptBad failed: ${eoptBad.status}\nstdout: ${eoptBad.stdout}\nstderr: ${eoptBad.stderr}`);
  assert.deepEqual(
    JSON.parse(eoptBad.stdout).map((d) => [d.line, d.code]),
    [
      [2, 2375],
      [3, 2412],
      [5, 2412],
      [7, 2375],
      [8, 2322],
    ],
  );

  // NUIA: tuple destructure from array, object numeric destructure from array, arr[i]++, arr[i] += ..., r.foo on Record
  const nuiaCfg = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, noUncheckedIndexedAccess: true },
  };
  const nuiaBadDir = makeTempProject(t, nuiaCfg, {
    'nuia.ts': [
      'export function f1(arr: number[]): number { const [a] = arr; return a; }',
      'export function f2(arr: number[]): number { const { 0: x } = arr; return x; }',
      'export function f3(arr: number[], i: number): void { arr[i] += 1; }',
      'export function f4(arr: string[], i: number): void { arr[i] += "x"; }',
      'export function f5(r: Record<string, number>): number { return r.foo; }',
    ].join('\n') + '\n',
  });
  const nuiaBad = spawnSync(checkBin, ['check', '--v2', '-p', path.join(nuiaBadDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(nuiaBad.status, 1, `nuiaBad failed: ${nuiaBad.status}\nstdout: ${nuiaBad.stdout}\nstderr: ${nuiaBad.stderr}`);
  assert.deepEqual(
    JSON.parse(nuiaBad.stdout).map((d) => [d.line, d.code]),
    [
      [1, 2322],
      [2, 2322],
      [3, 18048],
      [4, 18048],
      [5, 2322],
    ],
  );

  const nuiaIncDir = makeTempProject(t, nuiaCfg, {
    'inc.ts': 'export function inc(arr: number[], i: number): void { arr[i]++; }\n',
  });
  const nuiaInc = spawnSync(checkBin, ['check', '--v2', '-p', path.join(nuiaIncDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.notEqual(nuiaInc.status, 0, 'arr[i]++ must not be silently accepted under noUncheckedIndexedAccess');

  // compilerOptions.types security: reject ./evil, ., DEL byte, and package.json traversal
  const typesCfg = (types) => ({
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, skipLibCheck: true, types },
  });
  for (const badType of ['./evil', '.', 'foo\x7fbar']) {
    const dir = makeTempProject(t, typesCfg([badType]), {
      'a.ts': 'export const ok: number = 1;\n',
    });
    const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    assert.equal(res.status, 2, `types: [${JSON.stringify(badType)}] must be rejected`);
  }
  const pkgTravDir = makeTempProject(t, typesCfg(['evilpkg']), {
    'evil.d.ts': 'declare const EVIL: string;\n',
    'node_modules/@types/evilpkg/package.json': JSON.stringify({ name: '@types/evilpkg', types: '../../../evil.d.ts' }),
    'a.ts': 'export const ok: number = 1;\n',
  });
  const pkgTravRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(pkgTravDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(pkgTravRes.status, 2, 'package.json types traversal must be rejected');

  // Solid JSX soundness: <ui.Button />, <div id={123} onClick={42} />, <div {...obj} />, <Comp>{undefined}</Comp>, multiple children, @jsxImportSource react, class component
  const solidCfg = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, jsx: 'preserve', jsxImportSource: 'solid-js', exactOptionalPropertyTypes: true },
    include: ['*.ts', '*.tsx'],
  };
  const jsxDecl = [
    'declare namespace JSX {',
    '  interface Element {}',
    '  interface IntrinsicElements {',
    '    div: { id?: string; onClick?: (e: Event) => void; children?: JSX.Element | string };',
    '    span: { children?: string };',
    '  }',
    '}',
  ].join('\n') + '\n';

  const uiBtnDir = makeTempProject(t, solidCfg, {
    'ui.tsx': jsxDecl + [
      'const ui = { Button: (props: { label: string }) => <span>{props.label}</span> };',
      'export const bad = <ui.Button label={123} />;',
    ].join('\n') + '\n',
  });
  const uiBtnRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(uiBtnDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(uiBtnRes.status, 1, `ui.Button must be checked as component, got ${uiBtnRes.status}\nstdout: ${uiBtnRes.stdout}\nstderr: ${uiBtnRes.stderr}`);
  assert.deepEqual(JSON.parse(uiBtnRes.stdout).map((d) => [d.line, d.code]), [[9, 2322]]);

  const badIdDir = makeTempProject(t, solidCfg, {
    'badid.tsx': jsxDecl + 'export const bad = <div id={123} />;\n',
  });
  const badIdRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badIdDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(badIdRes.status, 1, `expected TS2322 for <div id={123} />, got ${badIdRes.status}\nstdout: ${badIdRes.stdout}\nstderr: ${badIdRes.stderr}`);
  assert.deepEqual(JSON.parse(badIdRes.stdout).map((d) => d.code), [2322]);

  const badIntDir = makeTempProject(t, solidCfg, {
    'badint.tsx': jsxDecl + 'export const bad = <div id={123} onClick={42} />;\n',
  });
  const badIntRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(badIntDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.notEqual(badIntRes.status, 0, '<div id={123} onClick={42} /> must never be silently accepted');

  const undeclIntDir = makeTempProject(t, solidCfg, {
    'undecl.tsx': 'export const bad = <div id={123} onClick={42} />;\n',
  });
  const undeclIntRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(undeclIntDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(undeclIntRes.status, 2, 'undeclared intrinsic element must decline');

  const spreadDir = makeTempProject(t, solidCfg, {
    'spread.tsx': jsxDecl + 'export const bad = (obj: { id: number }) => <div {...obj} />;\n',
  });
  const spreadRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(spreadDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(spreadRes.status, 2, 'spread diagnostic with an undisplayable callback type must decline');

  const childUndefDir = makeTempProject(t, solidCfg, {
    'cu.tsx': jsxDecl + [
      'function Comp(props: { children?: string }) { return <span>{props.children ?? ""}</span>; }',
      'export const bad = <Comp>{undefined}</Comp>;',
    ].join('\n') + '\n',
  });
  const childUndefRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(childUndefDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(childUndefRes.status, 1, `<Comp>{{undefined}}</Comp> must fail under EOPT, got ${childUndefRes.status}\nstdout: ${childUndefRes.stdout}\nstderr: ${childUndefRes.stderr}`);
  assert.deepEqual(JSON.parse(childUndefRes.stdout).map((d) => [d.line, d.code]), [[9, 2322]]);

  const multiChildDir = makeTempProject(t, solidCfg, {
    'mc.tsx': jsxDecl + [
      'function List(props: { children: string[] }) { return <span>{props.children.join(",")}</span>; }',
      'export const bad = <List>{1}{"ok"}</List>;',
    ].join('\n') + '\n',
  });
  const multiChildRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(multiChildDir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
  assert.equal(multiChildRes.status, 1, `multi-child must check each child against array element type, got ${multiChildRes.status}\nstdout: ${multiChildRes.stdout}\nstderr: ${multiChildRes.stderr}`);
  assert.deepEqual(JSON.parse(multiChildRes.stdout).map((d) => [d.line, d.code]), [[9, 2322]]);

  const pragmaDir = makeTempProject(t, solidCfg, {
    'pragma.tsx': '/** @jsxImportSource react */\nexport const el = <div />;\n',
  });
  const pragmaRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(pragmaDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(pragmaRes.status, 2, '@jsxImportSource react mismatch must decline');

  const classCompDir = makeTempProject(t, solidCfg, {
    'cls.tsx': jsxDecl + 'class Cls {}\nexport const el = <Cls />;\n',
  });
  const classCompRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(classCompDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(classCompRes.status, 2, 'class component in solid-js mode must decline');
});

test('v2 checks indexed bindings and updates, exact spreads and classic JSX', { skip: skipIfNoBin }, (t) => {
  function check(options, file, lines, expected) {
    const dir = makeTempProject(t, {
      compilerOptions: { ...baseConfig.compilerOptions, ...options },
      include: [file],
    }, { [file]: lines.join('\n') + '\n' });
    const result = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json'), '--json'], { encoding: 'utf8' });
    assert.equal(result.status, expected.length ? 1 : 0, result.stdout + result.stderr);
    const diagnostics = JSON.parse(result.stdout);
    assert.deepEqual(diagnostics.map(d => [d.line, d.code]), expected);
    if (file === 'view.tsx')
      assert.deepEqual(diagnostics.map(d => d.column), [14, 16, 20, 20, 40, 41, 23, 27]);
  }
  check({ noUncheckedIndexedAccess: true }, 'indexed.ts', [
    'export function f(r: Record<string, number>): number { const { a } = r; return a; }',
    'export function g(r: { a: number; [k: string]: number }): number { const { b } = r; return b; }',
    'export function h(r: { [k: number]: number }): number { const { 0: x } = r; return x; }',
    'export function inc(arr: number[], i: number): void { arr[i]++; }',
    'export function pre(arr: number[], i: number): void { ++arr[i]; }',
    'export function dec(arr: number[], i: number): void { arr[i]--; }',
    'export function down(arr: number[], i: number): void { --arr[i]; }',
    'export function nullable(arr: (number | null)[], i: number): void { arr[i]++; }',
    'export function guarded(arr: number[], i: number): void { if (arr[i] !== undefined) { arr[i]++; } }',
    'export function fixed(tuple: [number]): void { tuple[0]++; }',
    'export function quoted(r: { [k: number]: number }): number { const { "0": x } = r; return x; }',
    'export function write(arr: number[], i: number): void { arr[i] = 1; }',
    'export function known(r: { a: number; [k: string]: number }): number { const { a } = r; return a; }',
    'export function fallback(r: Record<string, number>): number { const { a = 0 } = r; return a; }',
    'export function paren(arr: number[], i: number): void { (arr[i])++; }',
    'export function zero(arr: number[]): number { const { "0": x } = arr; return x; }',
    'export function max(r: { [k: number]: number }): number { const { "9007199254740991": x } = r; return x; }',
    'export function guardedNull(arr: (number | null)[], i: number) { if (arr[i] !== undefined) { arr[i]++; } }',
  ], [[1, 2322], [2, 2322], [3, 2322], [4, 2532], [5, 2532], [6, 2532], [7, 2532], [8, 2533], [11, 2322], [15, 2532], [16, 2322], [17, 2322], [18, 2531]]);
  check({ noUncheckedIndexedAccess: true }, 'guard.ts', [
    'export function grouped(a: number[], i: number) { if (a[i] !== undefined) { (a[i])++; } }',
  ], []);
  for (const source of [
    'export function hex(r: { [k: number]: number }): number { const { 0x1: x } = r; return x; }',
    'export function unsafe(r: { [k: number]: number }) { const { "9007199254740993": x } = r; }',
    'export function leading(r: { [k: number]: number }) { const { "01": x } = r; }',
    'export function readonlyInc(arr: readonly number[], i: number) { arr[i]++; }',
    'export function stringInc(arr: string[], i: number) { arr[i]++; }',
    'declare const src: { a?: number | undefined }; export const missing: { a?: number; b: number } = { ...src };',
    'declare const src: { a?: number | undefined }; export const indexed: { a?: number; [k: string]: number | undefined } = { ...src, b: "x" };',
    'declare const src: { a?: number | undefined; b: string }; export const mismatch: { a?: number; b: number } = { ...src };',
  ]) {
    const dir = makeTempProject(t, {
      compilerOptions: { ...baseConfig.compilerOptions, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true },
      include: ['decline.ts'],
    }, { 'decline.ts': source });
    const declined = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    assert.equal(declined.status, 2, source + declined.stdout + declined.stderr);
    assert.doesNotMatch(declined.stdout + declined.stderr, /TS2375/);
  }
  check({ exactOptionalPropertyTypes: true }, 'missing.ts', [
    'declare const src: { a?: number | undefined }; export const late: { a?: number; b: number; c: number } = { c: 1, ...src };',
  ], [[1, 2741]]);
  check({ exactOptionalPropertyTypes: true }, 'spread.ts', [
    'declare const src: { a?: number | undefined };',
    'declare const flag: boolean;',
    'export const first: { a?: number } = { ...src };',
    'export const second: { a?: number } = { ...(flag ? src : {}) };',
    'export const third: Partial<{ a: number }> = { ...src };',
    'export const ok: { a?: number } = { ...src, a: 1 };',
    'declare const overwrite: { a: number };',
    'declare const a: { a?: number | undefined };',
    'declare function exact(v: typeof src): v is { a?: number };',
    'export const mixed: { a?: number; b: number } = { ...src, b: 1 };',
    'export const merged: { a?: number } = { ...src, ...overwrite };',
    'export const explicit: { a?: number } = { ...(flag ? src : {}), a: 1 };',
    'export const plain: { a?: number } = { a: 1 };',
    'export const narrowed: { a?: number } = { ...(exact(src) ? src : {}) };',
    'declare const good: { a?: number };',
    'export const optional: { a?: number } = { ...src, ...good };',
    'export const required: { a?: number } = { a: 1, ...src };',
  ], [[3, 2375], [4, 2375], [5, 2375], [10, 2375], [16, 2375], [17, 2375]]);
  check({ exactOptionalPropertyTypes: true, jsx: 'react', jsxFactory: 'h' }, 'view.tsx', [
    'export {};',
    'declare function h(...args: any[]): any;',
    'declare global { namespace JSX {',
    'interface Element { node: number }',
    'interface IntrinsicElements { div: { title?: string; content?: string } }',
    'interface ElementChildrenAttribute { content: {} }',
    '} }',
    'const bad = <div title={undefined} />;',
    'const child = <div>{undefined}</div>;',
    'const ok = <div title="ok" />;',
    'const wrong = <div title={42} />;',
    'const mixed = <div title={42} content={undefined} />;',
    'const reverse = <div title={undefined} content={42} />;',
    'const badChild = <div title={undefined}>{42}</div>;',
    'const badTitle = <div title={42}>{undefined}</div>;',
    'let s: string = "";',
    'const inner = <div title={s = undefined} />;',
  ], [[8, 2375], [9, 2375], [11, 2322], [12, 2322], [13, 2322], [14, 2322], [15, 2322], [17, 2322]]);
});

test('v2 indexed exports, large record relation, typeof pre-scan, and parallel Pass-2 parity', { skip: skipIfNoBin }, (t) => {
  // 1. Barrel with > 16 exports + large record (>= 20 fields) + typeof query.
  const exportsLines: string[] = [];
  const fieldsA: string[] = [];
  const fieldsB: string[] = [];
  for (let i = 0; i < 24; i++) {
    exportsLines.push(`export const v${i}: number = ${i};`);
    fieldsA.push(`f${i}: number;`);
    fieldsB.push(i === 23 ? `f${i}: string;` : `f${i}: number;`);
  }
  const files: Record<string, string> = {
    'barrel.ts': [
      ...exportsLines,
      `export interface BigA { ${fieldsA.join(' ')} }`,
      `export interface BigB { ${fieldsB.join(' ')} }`,
      'export type MappedA = { [K in keyof BigA]: BigA[K] };',
      'export const cfg = { host: "localhost", port: 8080 };',
      'export type Cfg = typeof cfg;',
    ].join('\n'),
    'consumer.ts': [
      'import { v0, v15, v23, type BigA, type BigB, type MappedA, type Cfg } from "./barrel";',
      'declare const a: BigA;',
      'declare const ma: MappedA;',
      'export const ok: BigA = a;',
      'export const okMapped: BigA = ma;',
      'export const bad: BigB = a;',
      'export const sum: number = v0 + v15 + v23;',
      'export const c: Cfg = { host: "x", port: 1 };',
    ].join('\n'),
  };
  const dir1 = makeTempProject(t, {
    compilerOptions: { ...baseConfig.compilerOptions },
    include: ['barrel.ts', 'consumer.ts'],
  }, files);
  const res1 = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir1, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res1.status, 1, res1.stdout + res1.stderr);
  assert.match(res1.stdout + res1.stderr, /TS2322/);

  // 2. Cyclic 10-file SCC with >= 512 pending constraints to exercise parallel Pass-2 vs PULSEC_SINGLE_THREAD=1.
  const cycFiles: Record<string, string> = {};
  const reexports: string[] = [];
  for (let i = 0; i < 10; i++) {
    reexports.push(`export * from "./m${i}";`);
    const lines = [
      'import type { Box } from "./index";',
      `export type Local${i}<T extends number> = Box<T>;`,
      `export function ov${i}(x: number): number;`,
      `export function ov${i}(x: string): string;`,
      `export function ov${i}(x: number | string): number | string { return x; }`,
      `export class Cls${i} { m(x: number): this; m(x: string): this; m(_x: number | string): this { return this; } }`,
    ];
    for (let j = 0; j < 60; j++) {
      lines.push(`export type Check${i}_${j} = Local${i}<${j}>;`);
    }
    cycFiles[`m${i}.ts`] = lines.join('\n');
  }
  cycFiles['index.ts'] = [
    'export interface Box<T extends number> { value: T; }',
    ...reexports,
  ].join('\n');

  const dirClean = makeTempProject(t, {
    compilerOptions: { ...baseConfig.compilerOptions },
    include: ['index.ts', 'm*.ts'],
  }, cycFiles);
  const cleanPar = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dirClean, 'tsconfig.json')], { encoding: 'utf8' });
  const cleanSer = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dirClean, 'tsconfig.json')], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_SINGLE_THREAD: '1' },
  });
  assert.equal(cleanPar.status, 0, cleanPar.stdout + cleanPar.stderr);
  assert.equal(cleanSer.status, 0, cleanSer.stdout + cleanSer.stderr);

  // Inject a constraint violation in m9.ts and verify parallel Pass-2 catches it identically to single-threaded.
  const badCycFiles = {
    ...cycFiles,
    'm9.ts': `${cycFiles['m9.ts']}\nexport type Broken = Local9<string>;\n`,
  };
  const dirBad = makeTempProject(t, {
    compilerOptions: { ...baseConfig.compilerOptions },
    include: ['index.ts', 'm*.ts'],
  }, badCycFiles);
  const badPar = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dirBad, 'tsconfig.json')], { encoding: 'utf8' });
  const badSer = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dirBad, 'tsconfig.json')], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_SINGLE_THREAD: '1' },
  });
  assert.equal(badPar.status, badSer.status, `par=${badPar.status} ser=${badSer.status}\n${badPar.stdout}\n${badSer.stdout}`);
  assert.equal(badPar.stdout, badSer.stdout);
  assert.notEqual(badPar.status, 0);
});
