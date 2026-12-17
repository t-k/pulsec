#!/usr/bin/env node
/**
 * S0 Type-Aware Mutation Parity Harness (50+ mutations per project).
 *
 * Appends 50 distinct type-error probes across 6 categories (argument type/arity,
 * property access, return/assignment, optional/null/narrowing, generic constraints,
 * import/export boundaries) one at a time, filters to mutations that trigger a NEW
 * diagnostic on the Go reference oracle, and asserts exact byte-for-byte parity
 * (stdout + exit code) against the C11 candidate binary.
 *
 * Usage:
 *   node packages/check/bench/v2-oracle/mutations.mjs \
 *     <c-binary> <go-oracle> <fixtures-dir> [project...] [--v2]
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const rawArgs = process.argv.slice(2);
const useV2 = rawArgs.includes('--v2');
const positional = rawArgs.filter((a) => a !== '--v2');
const [cBin, goBin, fixturesDir, ...selected] = positional;
if (!cBin || !goBin || !fixturesDir) {
  console.error('Usage: node mutations.mjs <c-binary> <go-oracle> <fixtures-dir> [project...] [--v2]');
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const targets = selected.length
  ? manifest.projects.filter((p) => selected.includes(p.name))
  : manifest.projects;

// 50 deterministic type-aware mutations across 6 semantic categories (10+10+10+8+6+6 = 50).
const MUTATIONS = [
  // 1. Argument type & arity (10)
  ['arg-type-1', 'function __m1(a: number) { return a; } __m1("bad");'],
  ['arg-type-2', 'function __m2(a: string, b: boolean) { return a; } __m2("ok", 123);'],
  ['arg-arity-1', 'function __m3(a: number, b: number) { return a + b; } __m3(1);'],
  ['arg-arity-2', 'function __m4(a: number) { return a; } __m4(1, 2);'],
  ['arg-rest-1', 'function __m5(...xs: number[]) { return xs.length; } __m5(1, "x");'],
  ['arg-tuple-1', 'function __m6(p: [string, number]) { return p[0]; } __m6([1, "a"]);'],
  ['arg-cb-1', 'function __m7(f: (x: number) => string) { return f(1); } __m7((x: string) => x);'],
  ['arg-cb-2', 'function __m8(f: (x: number) => number) { return f(1); } __m8((x) => String(x));'],
  ['arg-union-1', 'function __m9(k: "a" | "b") { return k; } __m9("c");'],
  ['arg-obj-1', 'function __m10(o: { x: number }) { return o.x; } __m10({ x: 1, extra: true });'],
  // 2. Property name & access (10)
  ['prop-miss-1', 'const __p1 = { a: 1 }; const __p1v = __p1.missing;'],
  ['prop-ro-1', 'const __p2: { readonly a: number } = { a: 1 }; __p2.a = 2;'],
  ['prop-idx-1', 'const __p3: Record<string, number> = { a: "bad" };'],
  ['prop-idx-2', 'const __p4: { a: number } = { a: 1 }; const __p4v: string = __p4["a"];'],
  ['prop-nested-1', 'const __p5: { a: { b: number } } = { a: { b: "no" } };'],
  ['prop-priv-1', 'class __P6 { private x = 1; } const __p6 = new __P6().x;'],
  ['prop-arr-1', 'const __p7: readonly number[] = [1]; __p7.push(2);'],
  ['prop-tup-1', 'const __p8: [number] = [1]; const __p8v = __p8[1];'],
  ['prop-weak-1', 'interface __P9 { a?: number; b?: string; } const __p9: __P9 = { c: 1 };'],
  ['prop-this-1', 'class __P10 { x = 1; m() { return this.missing; } }'],
  // 3. Return & assignment (10)
  ['ret-1', 'function __r1(): number { return "bad"; }'],
  ['ret-2', 'function __r2(): string {}'],
  ['ret-3', 'async function __r3(): Promise<number> { return "bad"; }'],
  ['assign-1', 'let __a1: number = 1; __a1 = "bad";'],
  ['assign-2', 'const __a2 = 1; __a2 = 2;'],
  ['assign-3', 'const __a3: boolean = 123;'],
  ['assign-4', 'const __a4: number[] = [1, "bad"];'],
  ['assign-5', 'const __a5: number = 1 + true;'],
  ['assign-6', 'const __a6: { a: number; b: string } = { a: 1 };'],
  ['assign-7', 'const __a7: () => number = () => "bad";'],
  // 4. Optional, null & narrowing (8)
  ['null-1', 'function __n1(x: string | null) { return x.length; }'],
  ['null-2', 'function __n2(x?: number): number { return x; }'],
  ['null-3', 'function __n3(x: string | number): string { if (typeof x === "number") return x; return x; }'],
  ['null-4', 'type __N4 = { k: "a"; v: number } | { k: "b"; v: string }; function __n4(x: __N4): number { return x.k === "b" ? x.v : x.v; }'],
  ['null-5', 'const __n5: { a?: { b: number } } = {}; const __n5v: number = __n5.a?.b;'],
  ['null-6', 'function __n6(x: unknown): number { return x; }'],
  ['null-7', 'function __n7(x: never): void {} __n7(1);'],
  ['null-8', 'function __n8(x: string | undefined): string { if (!x) return x; return x; }'],
  // 5. Generic constraints & type arguments (6)
  ['gen-1', 'function __g1<T extends string>(x: T): T { return x; } __g1(123);'],
  ['gen-2', 'type __G2<T extends { id: number }> = T["id"]; type __G2Bad = __G2<{ id: string }>;'],
  ['gen-3', 'function __g3<T, K extends keyof T>(o: T, k: K) { return o[k]; } __g3({ a: 1 }, "b");'],
  ['gen-4', 'type __G4<T> = T extends string ? number : boolean; const __g4: __G4<string> = true;'],
  ['gen-5', 'interface __G5<T> { v: T } const __g5: __G5<number> = { v: "bad" };'],
  ['gen-6', 'const __g6: Promise<number> = Promise.resolve("bad");'],
  // 6. Import/export & declaration boundaries (6)
  ['decl-1', 'const __d1: __MissingTypeName = 1;'],
  ['decl-2', 'const __d2 = __missingValueName;'],
  ['decl-3', 'type __D3 = { a: number }; const __d3 = __D3;'],
  ['decl-4', 'class __D4 implements { a: number } {}'],
  ['decl-5', 'interface __D5 { a: number } interface __D5 { a: string }'],
  ['decl-6', 'const __d6: number = 1; const __d6: number = 2;'],
];

function invoke(exe, args) {
  const r = spawnSync(exe, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.signal || /Sanitizer|runtime error:/.test(r.stderr || '')) {
    throw new Error(`Crash/sanitizer in ${exe}: ${r.signal} ${r.stderr}`);
  }
  return { status: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

let anyFail = false;
for (const spec of targets) {
  const src = join(fixturesDir, spec.name, spec.subdir);
  const work = mkdtempSync(join(realpathSync(tmpdir()), `pulsec-mut-${spec.name}-`));
  try {
    const extra = {
      preact: ['test/ts'],
      hono: ['tsconfig.build.json', 'tsconfig.base.json', 'node_modules/@types/node', 'node_modules/undici-types'],
      kysely: ['pulsec-buffer.d.ts'],
    };
    for (const f of ['src', ...(extra[spec.name] ?? [])]) {
      if (existsSync(join(src, f))) cpSync(join(src, f), join(work, f), { recursive: true });
    }
    for (const f of ['package.json', 'tsconfig.json', 'tsconfig.pulsec.json', 'pulsec-env.d.ts']) {
      if (existsSync(join(src, f))) cpSync(join(src, f), join(work, f));
    }
    const cfg = join(work, spec.tsconfig);
    const entry = join(work, spec.entry);
    const baseSrc = readFileSync(entry, 'utf8');
    const baseRef = invoke(resolve(goBin), ['check', '--reference', '-p', cfg, '--json']);

    let valid = 0, matched = 0, unsupported = 0, mismatched = 0;
    for (const [id, snippet] of MUTATIONS) {
      writeFileSync(entry, `${baseSrc}\n${snippet}\n`);
      const ref = invoke(resolve(goBin), ['check', '--reference', '-p', cfg, '--json']);
      if (ref.stdout === baseRef.stdout && ref.status === baseRef.status) continue; // not a diagnostic-producing mutation
      valid++;
      const cArgs = ['check', ...(useV2 ? ['--v2'] : []), '-p', cfg, '--json'];
      const actual = invoke(resolve(cBin), cArgs);
      if (actual.status === ref.status && actual.stdout === ref.stdout) {
        matched++;
      } else if (actual.status === 2) {
        unsupported++;
      } else {
        mismatched++;
        anyFail = true;
        console.error(`[MISMATCH] ${spec.name}/${id}: c rc=${actual.status} vs ref rc=${ref.status}`);
      }
    }
    writeFileSync(entry, baseSrc);
    console.log(JSON.stringify({ project: spec.name, mode: useV2 ? 'v2' : 'v1', valid, matched, unsupported, mismatched }));
    if (unsupported > 0) anyFail = true;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (anyFail) process.exit(1);
