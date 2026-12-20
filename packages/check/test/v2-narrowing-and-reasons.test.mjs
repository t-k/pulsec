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
    'node_modules/vite/client.d.ts': 'declare module "*.css" {}\n',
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

test('v2 typechecks .tsx elements, attributes, children, fragments, and component props under solid-js jsx: preserve', { skip: skipIfNoBin }, (t) => {
  const solidCfg = {
    ...baseConfig,
    compilerOptions: { ...baseConfig.compilerOptions, jsx: 'preserve', jsxImportSource: 'solid-js' },
    include: ['*.ts', '*.tsx'],
  };
  const okDir = makeTempProject(t, solidCfg, {
    'HeaderClock.tsx': [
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
    'bad.tsx': [
      'function Badge(props: { label: string; count: number }) {',
      '  return <span>{props.label}:{props.count}</span>;',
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
      [4, 2322],
      [5, 2322],
      [6, 2322],
    ],
  );

  // Unknown prop and missing required prop decline soundly.
  const unknownPropDir = makeTempProject(t, solidCfg, {
    'u.tsx': [
      'function Badge(props: { label: string }) { return <span>{props.label}</span>; }',
      'export const v = <Badge label="ok" extra={1} />;',
    ].join('\n') + '\n',
  });
  const unknownPropRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(unknownPropDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(unknownPropRes.status, 2);

  const missingPropDir = makeTempProject(t, solidCfg, {
    'm.tsx': [
      'function Badge(props: { label: string }) { return <span>{props.label}</span>; }',
      'export const v = <Badge />;',
    ].join('\n') + '\n',
  });
  const missingPropRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(missingPropDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(missingPropRes.status, 2);

  // Undeclared component declines soundly.
  const missingCompDir = makeTempProject(t, solidCfg, {
    'c.tsx': 'export const v = <NoSuchComp />;\n',
  });
  const missingCompRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(missingCompDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(missingCompRes.status, 2);
});
