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
    compilerOptions: { ...baseConfig.compilerOptions, noUncheckedIndexedAccess: true },
  }, {
    'a.ts': 'export const x: number = 1;\n',
  });
  const res = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /unsupported compilerOptions\.noUncheckedIndexedAccess=true/);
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

test('v2 accepts jsx: "preserve" and jsxImportSource, checks .tsx logic, and soundly declines untyped JSX elements', { skip: skipIfNoBin }, (t) => {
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

  const jsxElemDir = makeTempProject(t, jsxConfig, {
    'elem.tsx': 'export const view = <div>hello</div>;\n',
  });
  const jsxElemRes = spawnSync(checkBin, ['check', '--v2', '-p', path.join(jsxElemDir, 'tsconfig.json')], { encoding: 'utf8' });
  assert.equal(jsxElemRes.status, 2, `expected exit 2, got ${jsxElemRes.status}\nstdout: ${jsxElemRes.stdout}\nstderr: ${jsxElemRes.stderr}`);
  assert.match(jsxElemRes.stderr, /unsupported check \(/);
});

test('v2 collects all unsupported compilerOptions and prints project-level decline once', { skip: skipIfNoBin }, (t) => {
  const dir = makeTempProject(t, {
    ...baseConfig,
    compilerOptions: {
      ...baseConfig.compilerOptions,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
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
  assert.match(lines[0], /unsupported compilerOptions: noUncheckedIndexedAccess=true, exactOptionalPropertyTypes=true/);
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
