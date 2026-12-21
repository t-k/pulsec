import test from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../dist/compiler.mjs';

test('jsx: preserve on .ts with @ in strings, imports, comments, and templates stays on native-pulse', () => {
  const cases = [
    ['string literal', 'export const a: string = "@x";'],
    ['scoped import', 'import { a } from "@s/b"; export const c: number = a;'],
    ['JSDoc tag', '/** @see b */\nexport const c: number = 1;'],
    ['line comment', '// @ts-expect-error note\nexport const c: number = 1;'],
    ['template literal', 'export const t: string = `@scope/${1}`;'],
  ];

  for (const [label, src] of cases) {
    for (const target of ['es2022', 'es2023', 'esnext']) {
      const res = compile(src, {
        file: 'a.ts',
        jsx: 'preserve',
        target,
        fallback: 'none',
        details: true,
      });
      assert.equal(res.diagnostics.length, 0, `${label} (${target}) diagnostics`);
      assert.notEqual(res.code, null, `${label} (${target}) code`);
      assert.equal(res.details.fallback, false, `${label} (${target}) fallback`);
      assert.ok(
        res.details.engine === 'native-pulse' || res.details.engine === 'native-fast-strip',
        `${label} (${target}) expected native engine, got ${res.details.engine}`,
      );
    }
  }
});

test('jsx: preserve on .ts with sourceMap: true and @ in string stays native', () => {
  const res = compile('export const a: string = "@x";', {
    file: 'a.ts',
    jsx: 'preserve',
    target: 'es2022',
    sourceMap: true,
    fallback: 'none',
    details: true,
  });
  assert.equal(res.diagnostics.length, 0);
  assert.notEqual(res.code, null);
  assert.notEqual(res.sourceMap, null);
  assert.equal(res.details.fallback, false);
});

test('jsx: preserve on .tsx with @ in JSX attributes/text/imports and target es2022 stays native', () => {
  const src = 'import { x } from "@scope/pkg";\nexport const A = () => <div title="@x">@y {x}</div>;';
  const res = compile(src, {
    file: 'a.tsx',
    jsx: 'preserve',
    target: 'es2022',
    fallback: 'none',
    details: true,
  });
  assert.equal(res.diagnostics.length, 0);
  assert.notEqual(res.code, null);
  assert.match(res.code, /<div title="@x">@y \{x\}<\/div>/);
  assert.equal(res.details.fallback, false);
});

test('actual Stage 3 decorator with target es2022 still lowers properly', () => {
  const src = 'function dec(v: any) { return v; }\n@dec\nexport class C {}';
  const res = compile(src, {
    file: 'a.ts',
    jsx: 'preserve',
    target: 'es2022',
    details: true,
  });
  assert.equal(res.diagnostics.length, 0);
  assert.notEqual(res.code, null);
  assert.doesNotMatch(res.code, /^\s*@dec\b/m);
});
