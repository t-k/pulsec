import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { analyzeModule } from '../src/index.mjs';

let sequence = 0;
async function compare(source, file, expectedCalls) {
  const options = file ? { file } : undefined;
  let code = source;
  if (/\.tsx?$/.test(file ?? '')) {
    const compiled = ts.transpileModule(source, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: 'probe', jsxFragmentFactory: 'Fragment' },
    });
    assert.deepEqual(compiled.diagnostics.map(d => d.messageText), []);
    code = compiled.outputText;
  }
  let calls = 0;
  const globals = { probe() { calls++; return 1; }, Fragment: 'fragment', module: { exports: {} }, exports: {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  try {
    Object.assign(globalThis, globals);
    const ns = await import(`data:text/javascript,${encodeURIComponent(code)}#${sequence++}`);
    assert.equal(calls, expectedCalls, source);
    const analysis = analyzeModule(source, options);
    const runtimeNames = analysis.exports.filter(e => !e.isType).map(e => e.name);
    assert.deepEqual([...new Set(runtimeNames)].sort(), Object.keys(ns).sort(), source);
    if (calls) assert.notEqual(analysis.sideEffectStatus, 'pure', source);
    return analysis;
  } finally {
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  }
}

test('a generic call signature in a TSX type literal preserves subsequent exports and effects', async () => {
  for (const decl of [
    'function pick(x: { <T>(x: T): T }): void; function pick(x: any) {}',
    'function pick(): { <T>(x: T): T }; function pick() { return x => x }',
    'export function pick(x: { <T>(x: T): T }): void; export function pick(x: any) {}',
    'type Call = { <T>(x: T): T };',
    'export type Call = { <T>(x: T): T };',
  ]) {
    await compare(decl+' export const result=probe();', 'input.tsx', 1);
  }
});

test('division after a function expression and regex after a case declaration preserve the next export', async () => {
  for (const body of [
    'return async function(){} / import("data:text/javascript,") / 2',
    'label: (function named(){} / divisor);',
    'switch(1){case 1: function named(){} /[/*]/.test(0);}',
    'const x=1 ? 0 : function named(){} / import("data:text/javascript,") / divisor;',
  ]) {
    for (const file of [undefined, 'input.mjs']) {
      const result = await compare(`export function deferred(divisor){${body}}export const value=probe();`, file, 1);
      if (body.includes('import(')) assert.deepEqual(result.dynamicImports.map(i => i.specifier), ['data:text/javascript,']);
    }
  }
});

test('negative literal type arguments preserve the call and runtime export names', async () => {
  await compare('export const v=probe<-1, number>();', 'input.ts', 1);
});

test('computed CommonJS export keys and calls after an export assignment run on load', async () => {
  await compare('module.exports = 1\nprobe()', 'input.cjs', 1);
  await compare('exports[probe()] = 1', 'input.cjs', 1);
});

test('JSX elements and fragments invoke their factory at evaluation time', async () => {
  for (const source of [
    'export const value=<div/>;',
    'export default <><div/></>;',
    '<div/>; export const value=1;',
    'const T=1; export default <T>(x: T): T</T>;',
  ]) {
    await compare(source, 'input.tsx', source.includes('<>') ? 2 : 1);
  }
  const deferred = await compare('export const render=()=> <div/>;', 'input.tsx', 0);
  assert.equal(deferred.sideEffectStatus, 'pure');
});
