import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeModule,
  analyzeModuleRaw,
  extractSpecifiers,
  analyzeBatch,
  analyzeFiles,
  analyzeDirectory,
} from '../dist/index.mjs';

test('O1: static imports (default, named, namespace, type, inline type, side-effect, attributes, TS import=require)', () => {
  const src = `
import 'reflect-metadata';
import React, { useState, useEffect as eff, type FC, 'str-key' as strKey } from 'react';
import * as utils from './utils.js';
import type { Config } from './config.js';
import type DefaultType from './types.js';
import type * as AllTypes from './all-types.js';
import json from './data.json' with { type: 'json' };
import defer * as heavy from './heavy.js';
import source wasmMod from './mod.wasm';
import fsCompat = require('node:fs');
`;
  const res = analyzeModule(src, { file: 'app.ts' });
  assert.equal(res.hasModuleSyntax, true);
  assert.equal(res.moduleFormat, 'mixed'); // ESM + TS import = require
  assert.equal(res.sideEffectFreeHint, false); // side-effect import

  assert.equal(res.imports.length, 9);

  // 0: side-effect
  assert.equal(res.imports[0].specifier, 'reflect-metadata');
  assert.equal(res.imports[0].isSideEffectOnly, true);
  assert.equal(res.imports[0].bindings.length, 0);

  // 1: React + named + inline type + string literal name
  assert.equal(res.imports[1].specifier, 'react');
  assert.equal(res.imports[1].kind, 'value');
  assert.deepEqual(res.imports[1].bindings, [
    { kind: 'default', imported: 'default', local: 'React', isType: false },
    { kind: 'named', imported: 'useState', local: 'useState', isType: false },
    { kind: 'named', imported: 'useEffect', local: 'eff', isType: false },
    { kind: 'named', imported: 'FC', local: 'FC', isType: true },
    { kind: 'named', imported: 'str-key', local: 'strKey', isType: false },
  ]);

  // 2: namespace
  assert.equal(res.imports[2].specifier, './utils.js');
  assert.deepEqual(res.imports[2].bindings, [
    { kind: 'namespace', imported: '*', local: 'utils', isType: false },
  ]);

  // 3-5: type-only imports
  assert.equal(res.imports[3].kind, 'type');
  assert.equal(res.imports[3].bindings[0].isType, true);
  assert.equal(res.imports[4].kind, 'type');
  assert.equal(res.imports[4].bindings[0].kind, 'default');
  assert.equal(res.imports[5].kind, 'type');
  assert.equal(res.imports[5].bindings[0].kind, 'namespace');

  // 6: import attributes
  assert.equal(res.imports[6].specifier, './data.json');
  assert.equal(res.imports[6].attributes, "{ type: 'json' }");

  // 7-8: defer / source phase
  assert.equal(res.imports[7].isDeferred, true);
  assert.equal(res.imports[8].isSourcePhase, true);

  // TS import = require
  assert.equal(res.requires.length, 1);
  assert.equal(res.requires[0].specifier, 'node:fs');
  assert.equal(res.requires[0].isTsImportEquals, true);
});

test('O2: static exports (var/let/const, destructuring, fn, class, enum, namespace, interface, type, default, named, export=)', () => {
  const src = `
export const a = 1;
export let { b, c: renamedC = 2, ...restObj } = obj;
export var [d, , ...restArr] = arr;
export async function* gen() {}
export abstract class Base {}
export const enum Color { Red, Blue }
export namespace Util { export const x = 1; }
export interface User { id: string }
export type ID = string | number;
export declare function externalFn(): void;
export default class DefaultCls {}
const localX = 1;
export { localX as exportedX, type User as UserAlias };
`;
  const res = analyzeModule(src, { file: 'exports.ts' });
  assert.equal(res.hasModuleSyntax, true);
  assert.equal(res.moduleFormat, 'esm');
  assert.equal(res.facade, false);

  const byName = new Map(res.exports.map(e => [e.name, e]));
  assert.equal(byName.get('a')?.declaration, 'const');
  assert.equal(byName.get('a')?.kind, 'value');
  assert.equal(byName.get('User')?.kind, 'type');
  assert.equal(byName.get('default')?.kind, 'default');
  assert.equal(byName.get('b')?.declaration, 'let');
  assert.equal(byName.get('renamedC')?.declaration, 'let');
  assert.equal(byName.get('restObj')?.declaration, 'let');
  assert.equal(byName.get('d')?.declaration, 'var');
  assert.equal(byName.get('restArr')?.declaration, 'var');
  assert.equal(byName.get('gen')?.declaration, 'function');
  assert.equal(byName.get('Base')?.declaration, 'class');
  assert.equal(byName.get('Color')?.declaration, 'enum');
  assert.equal(byName.get('Util')?.declaration, 'namespace');
  assert.equal(byName.get('User')?.isType, true);
  assert.equal(byName.get('User')?.declaration, 'interface');
  assert.equal(byName.get('ID')?.isType, true);
  assert.equal(byName.get('ID')?.declaration, 'type');
  assert.equal(byName.get('externalFn')?.isType, true);
  assert.equal(byName.get('default')?.local, 'DefaultCls');
  assert.equal(byName.get('exportedX')?.local, 'localX');
  assert.equal(byName.get('UserAlias')?.isType, true);
});

test('O3: re-exports & facade barrel detection', () => {
  const barrel = `
export { a, b as c, type T } from './mod1.js';
export type { OnlyType } from './types.js';
export * from './all.js';
export * as ns from './ns.js';
export type * as typeNs from './type-ns.js';
export { default } from './json.json' with { type: 'json' };
`;
  const res = analyzeModule(barrel, { file: 'index.ts' });
  assert.equal(res.facade, true);
  assert.equal(res.sideEffectFreeHint, true);
  assert.equal(res.reexports.length, 6);

  assert.equal(res.reexports[0].specifier, './mod1.js');
  assert.equal(res.reexports[0].bindings.length, 3);
  assert.equal(res.reexports[0].bindings[1].imported, 'b');
  assert.equal(res.reexports[0].bindings[1].exported, 'c');
  assert.equal(res.reexports[0].bindings[2].isType, true);

  assert.equal(res.reexports[1].kind, 'type');
  assert.equal(res.reexports[2].isStar, true);
  assert.equal(res.reexports[2].namespaceAlias, null);
  assert.equal(res.reexports[3].isStar, true);
  assert.equal(res.reexports[3].namespaceAlias, 'ns');
  assert.equal(res.reexports[4].kind, 'type');
  assert.equal(res.reexports[4].namespaceAlias, 'typeNs');
  assert.equal(res.reexports[5].attributes, "{ type: 'json' }");
});

test('O4: dynamic imports, CJS require/exports, import.meta, and false-positive rejection', () => {
  const src = `
export async function load(name: string) {
  const a = await import('./static-dyn.js');
  const b = await import(\`./static-tpl.js\`);
  const c = await import(\`./dir/\${name}.js\`);
  const d = await import(name);
  const fake1 = obj.import('./not-dynamic.js');
  const fake2 = obj?.require('./not-require.js');
  const req1 = require('./cjs-dep.cjs');
  const req2 = require.resolve('./cjs-resolved.cjs');
  const req3 = require(name);
  const url = import.meta.url;
  const dir = import.meta.dirname;
  return { a, b, c, d, fake1, fake2, req1, req2, req3, url, dir };
}
const obj = { import: () => {}, export: 1 };
`;
  const res = analyzeModule(src, { file: 'dyn.ts' });

  assert.equal(res.dynamicImports.length, 4);
  assert.equal(res.dynamicImports[0].specifier, './static-dyn.js');
  assert.equal(res.dynamicImports[0].isDynamic, false);
  assert.equal(res.dynamicImports[1].specifier, './static-tpl.js');
  assert.equal(res.dynamicImports[1].isDynamic, false);
  assert.equal(res.dynamicImports[2].specifier, null);
  assert.equal(res.dynamicImports[2].isDynamic, true);
  assert.equal(res.dynamicImports[3].specifier, null);
  assert.equal(res.dynamicImports[3].isDynamic, true);

  assert.equal(res.requires.length, 3);
  assert.equal(res.requires[0].specifier, './cjs-dep.cjs');
  assert.equal(res.requires[0].isResolve, false);
  assert.equal(res.requires[1].specifier, './cjs-resolved.cjs');
  assert.equal(res.requires[1].isResolve, true);
  assert.equal(res.requires[2].specifier, null);
  assert.equal(res.requires[2].isDynamic, true);

  assert.equal(res.importMeta.hasImportMeta, true);
  assert.equal(res.importMeta.usesUrl, true);
  assert.equal(res.importMeta.usesDirname, true);
  assert.equal(res.importMeta.usesResolve, false);

  // Pure CJS module
  const cjs = `
const x = require('./a');
exports.foo = 1;
module.exports.bar = 2;
module.exports = { foo: 1, bar: 2 };
`;
  const cjsRes = analyzeModule(cjs, { file: 'mod.cjs' });
  assert.equal(cjsRes.moduleFormat, 'cjs');
  assert.equal(cjsRes.hasModuleSyntax, false);
  assert.equal(cjsRes.requires.length, 1);
  assert.equal(cjsRes.cjsExports.length, 3);
  assert.equal(cjsRes.cjsExports[0].name, 'foo');
  assert.equal(cjsRes.cjsExports[1].name, 'bar');
  assert.equal(cjsRes.cjsExports[2].isModuleExports, true);
});

test('O5: lexical hazards (comments, strings, nested templates, regex vs div, JSX text quotes, UTF-8/surrogate pairs)', () => {
  const src = `#!/usr/bin/env node
// import 'commented-line';
/*
  export const commented = 1;
  import 'commented-block';
*/
const s1 = "import 'in-double-quote'";
const s2 = 'export const inSingle = 1';
const tpl = \`outer \${\`inner \${import('./from-nested-tpl.js')}\`} after\`;
const re = /import ['"]fake['"]/g;
const div = a / b / c;
const emoji = "🚀 日本語テスト 😀";
import { realVal } from './real-after-unicode.js';
export function View() {
  return <div title="a">don't break // here {import('./from-jsx.js')}</div>;
}
`;
  const res = analyzeModule(src, { file: 'hazard.tsx' });
  assert.equal(res.imports.length, 1);
  assert.equal(res.imports[0].specifier, './real-after-unicode.js');
  assert.equal(res.imports[0].bindings[0].local, 'realVal');
  // Verify UTF-16 offsets align with JS string slice after emoji surrogate pairs!
  assert.equal(
    src.slice(res.imports[0].specifierStart, res.imports[0].specifierEnd),
    './real-after-unicode.js'
  );
  assert.equal(res.exports.length, 1);
  assert.equal(res.exports[0].name, 'View');

  const dynSpecs = res.dynamicImports.map(d => d.specifier).sort();
  assert.deepEqual(dynSpecs, ['./from-jsx.js', './from-nested-tpl.js']);
});

test('O6: Buffer input, raw API, extractSpecifiers, parallel analyzeBatch & analyzeFiles match single analyzeModule', () => {
  const sources = [
    `import { a } from './a.js'; export const x = a + 1;\n`,
    `export * from './b.js';\n`,
    `const c = require('./c.cjs'); module.exports = c;\n`,
    `// 日本語コメント 🚀\nimport { u } from './unicode.js'; export const v = u;\n`,
  ];

  // Buffer vs string consistency
  for (const s of sources) {
    const fromStr = analyzeModule(s);
    const fromBuf = analyzeModule(Buffer.from(s, 'utf8'));
    assert.deepEqual(
      fromBuf.imports.map(x => x.specifier),
      fromStr.imports.map(x => x.specifier)
    );
    assert.deepEqual(
      fromBuf.exports.map(x => x.name),
      fromStr.exports.map(x => x.name)
    );
    assert.equal(fromBuf.moduleFormat, fromStr.moduleFormat);
    assert.equal(fromBuf.facade, fromStr.facade);

    const raw = analyzeModuleRaw(s);
    assert.ok(raw instanceof Uint32Array);
    assert.ok(raw.length >= 2);
  }

  // extractSpecifiers fast-path
  assert.deepEqual(extractSpecifiers(sources[0]), [{ specifier: './a.js', kind: 'import' }]);

  // Parallel batch (replicate to 32 items to trigger C11 pthread pool!)
  const many = [];
  for (let i = 0; i < 32; i++) many.push(sources[i % sources.length]);
  const batchRes = analyzeBatch(many, { concurrency: 4 });
  assert.equal(batchRes.length, 32);
  for (let i = 0; i < 32; i++) {
    const single = analyzeModule(many[i]);
    assert.deepEqual(batchRes[i], single);
  }

  // Parallel disk analyzeFiles + analyzeDirectory
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-analyzer-test-'));
  try {
    const paths = [];
    for (let i = 0; i < 24; i++) {
      const p = path.join(tmp, `m${i}.ts`);
      fs.writeFileSync(p, sources[i % sources.length]);
      paths.push(p);
    }
    const fileRes = analyzeFiles(paths, { concurrency: 4 });
    assert.equal(fileRes.length, 24);
    for (let i = 0; i < 24; i++) {
      assert.equal(fileRes[i].error, null);
      assert.equal(fileRes[i].analysis.moduleFormat, analyzeModule(sources[i % sources.length]).moduleFormat);
    }
    const dirRes = analyzeDirectory(tmp, { concurrency: 4 });
    assert.equal(dirRes.length, 24);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
