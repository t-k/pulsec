import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeModule,
  analyzeModuleSymbolUsage,
} from '../src/index.mjs';

test('Track C-1 AST: TypeScript type operators and non-coerced composite literals stay pure', () => {
  const pureCases = [
    'type A = { a?: number };\nexport const v = { b: 1 } as A & { b: 1 };\n',
    'export const v = { b: 1 } satisfies Record<string, number> & { b: number };\n',
    'export const arr = [1 + 2, { a: 1 }, { b: 2 * 3 }];\n',
    'export const pair = [1 << 2, { nested: [3 - 1] }] as const;\n',
    'export class Service { static helper() { return sideEffect(); } instance() { return 1; } }\n',
    'class Internal { static create() { return new Internal(); } }\nexport { Internal };\n',
  ];
  for (const src of pureCases) {
    const res = analyzeModule(src, { file: 'mod.ts' });
    assert.equal(res.sideEffectStatus, 'pure', `Expected pure for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, true);
  }
});

test('Track C-1 AST: conversion hooks with Unicode/string escapes and local variable propagation are never pure', () => {
  const B = '\\';
  const nonPureCases = [
    `const o = { ${B}u0076alueOf() { globalThis.__hit = 1; return 2; } };\nexport const n = +o;\n`,
    `const o = { "value${B}u004ff"() { return 2; } };\nexport const n = o + 1;\n`,
    `const o = { "to${B}x53tring"() { return "x"; } };\nexport const s = \`\${o}\`;\n`,
    'const plain = { a: 1 };\nexport const coerced = +plain;\n',
    'const a = { x: 1 }, b = a * 2;\nexport { b };\n',
    'const fn = () => 1;\nexport const coercedFn = +fn;\n',
    'class Box {}\nexport const coercedCls = `${Box}`;\n',
  ];
  for (const src of nonPureCases) {
    const res = analyzeModule(src, { file: 'mod.ts' });
    assert.notEqual(res.sideEffectStatus, 'pure', `Expected non-pure for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, false);
  }
});

test('Track C-1 Scope: lexical, arrow, destructuring, and hoisted var/function shadowing of CJS bindings', () => {
  const B = '\\';

  // Shadowed `require`, `module`, `exports` must NOT emit CJS dependencies or CJS exports
  const shadowedCases = [
    'export function load(require: (id: string) => unknown) { return require("./not-cjs"); }\n',
    'export const fn = (require: any) => require("./not-cjs");\n',
    'export const fn = require => require("./not-cjs");\n',
    `export const fn = (${B}u0072equire: any) => require("./not-cjs");\n`,
    'export function unpack({ a: [require] }: any) { return require("./not-cjs"); }\n',
    'export function tryLoad() { try { work(); } catch (require: any) { return require("./not-cjs"); } }\n',
    'export function hoistedVar() { const x = require("./not-cjs"); var require = (s: string) => s; return x; }\n',
    'export function hoistedFn() { if (true) { require("./not-cjs"); } function require(_s: string) {} }\n',
    'export function localModule(module: any, exports: any) { module.exports = 1; exports.foo = 2; }\n',
    '{ const require = (s: string) => s; require("./block-local"); }\nexport const ok = 1;\n',
  ];
  for (const src of shadowedCases) {
    const res = analyzeModule(src, { file: 'mod.ts' });
    assert.deepEqual(res.requires, [], `Expected 0 CJS requires for:\n${src}`);
    assert.deepEqual(res.cjsExports, [], `Expected 0 CJS exports for:\n${src}`);
    assert.notEqual(res.moduleFormat, 'cjs', `Expected non-cjs format for:\n${src}`);
    assert.notEqual(res.moduleFormat, 'mixed', `Expected non-mixed format for:\n${src}`);
  }

  // Real CJS after an expired block or concise arrow scope MUST still be recorded
  {
    const src = [
      'const fake = require => require("./shadowed");',
      '{ const require = (id: string) => id; require("./block-shadowed"); }',
      'const real = require("./real-dep");',
      'module.exports.answer = real;',
    ].join('\n');
    const res = analyzeModule(src, { file: 'mixed.js' });
    assert.deepEqual(res.requires.map((r) => r.specifier), ['./real-dep']);
    assert.deepEqual(res.cjsExports.map((e) => e.name), ['answer']);
    assert.equal(res.moduleFormat, 'cjs');
  }

  // Ambient TypeScript `declare const require` and `import type { require }` must NOT shadow runtime CJS
  {
    const src = [
      'declare const require: (id: string) => any;',
      'import type { require as reqType } from "./types";',
      'export const loaded = require("./actual-runtime-dep");',
    ].join('\n');
    const res = analyzeModule(src, { file: 'ambient.ts' });
    assert.deepEqual(res.requires.map((r) => r.specifier), ['./actual-runtime-dep']);
    assert.equal(res.moduleFormat, 'mixed');
  }
});

test('Track C-1 Symbol Usage: regex literals, optional chaining, Unicode escapes, and arrow/destructuring shadowing', () => {
  const B = '\\';
  const shadowedOnlySrc = [
    'import { usedFn, unusedShadowed } from "./dep.js";',
    'export function run(obj) {',
    '  const re = /unusedShadowed/g;',
    '  const a = obj?.unusedShadowed;',
    '  const b = (unusedShadowed) => unusedShadowed();',
    '  const c = unusedShadowed => unusedShadowed();',
    '  const d = ({ x: [unusedShadowed] }) => unusedShadowed;',
    `  return [re, a, b, c, d, u${B}u0073edFn()];`,
    '}',
  ].join('\n');
  const analysis = analyzeModule(shadowedOnlySrc, { file: 'sym.js' });
  const usage = analyzeModuleSymbolUsage('sym.js', shadowedOnlySrc, analysis);
  const usedEntry = usage.bindings.find((b) => b.local === 'usedFn');
  const unusedEntry = usage.bindings.find((b) => b.local === 'unusedShadowed');
  assert.ok(usedEntry && usedEntry.used, 'Unicode-escaped reference marks usedFn as used');
  assert.ok(unusedEntry && !unusedEntry.used, 'regex/optional-chain/arrow-shadowed occurrences do not mark unusedShadowed as used');
  assert.deepEqual(usage.unusedImports.map((u) => u.local), ['unusedShadowed']);

  // Default async anonymous function parameter shadowing, return-regex vs member `.return` division, and braced/astral escapes
  const edgeSrc = [
    'import { usedDiv, unusedShadowed, 𐐷astral } from "./dep.js";',
    'export default async function (unusedShadowed) {',
    '  const o = { return: 8 };',
    '  const q = o.return / usedDiv / 2;',
    `  if (q > 0) return /unusedShadowed/.test(String(${B}u{10437}astral));`,
    '  return unusedShadowed;',
    '}',
  ].join('\n');
  const edgeAnalysis = analyzeModule(edgeSrc, { file: 'edge.js' });
  const edgeUsage = analyzeModuleSymbolUsage('edge.js', edgeSrc, edgeAnalysis);
  assert.deepEqual(edgeUsage.unusedImports.map((u) => u.local), ['unusedShadowed']);
  assert.ok(edgeUsage.bindings.find((b) => b.local === 'usedDiv')?.used);
  assert.ok(edgeUsage.bindings.find((b) => b.local === '𐐷astral')?.used);
});
