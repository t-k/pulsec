import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { bundleNative, FORMAT } from '../dist/bundler.mjs';
import { compile } from '../dist/compiler.mjs';

// `expr<T>` in front of a token that cannot start the right operand of `>` is an instantiation expression. Its type
// arguments have to go, in the bundler as well as in the compiler; `a < b > c` has to stay a comparison.

const read = (name: string) => readFileSync(new URL(`compiler-instantiation-follow${name}.tsv`, import.meta.url), 'utf8').trimEnd().split(/\r?\n/);
const load = (code: string) => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

function bundle(source: string, file: string): string {
  const entry = `/pulsec-instantiation/${file}`;
  const { chunks } = bundleNative({ entries: [entry], format: FORMAT.ESM, flags: 0, vfilePaths: [entry], vfileContents: [source] });
  assert.equal(chunks.length, 1);
  return chunks[0].code;
}

function reference(source: string, file: string): string {
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, verbatimModuleSyntax: true },
  }).outputText;
}

const head = `const a: any = (value?: any) => value ?? "called";
a.member = a; a.make = () => a; a.other = 7;
const b: any = "b", c: any = true;
interface Box<T> { value: T }
`;

const followers: Record<string, (expression: string, gap: string) => string> = {
  colon: (e, gap) => `c ? ${e}${gap}: b`,
  nullish: (e, gap) => `${e}${gap}?? b`,
  or: (e, gap) => `${e}${gap}|| b`,
  and: (e, gap) => `${e}${gap}&& b`,
  strictEqual: (e, gap) => `${e}${gap}=== b`,
  strictUnequal: (e, gap) => `${e}${gap}!== b`,
  equal: (e, gap) => `${e}${gap}== b`,
  unequal: (e, gap) => `${e}${gap}!= b`,
  as: (e, gap) => `${e}${gap}as any`,
  satisfies: (e, gap) => `${e}${gap}satisfies unknown`,
  asThenNullish: (e, gap) => `(${e}${gap}as Box<string> | null) ?? b`,
  conditional: (e, gap) => `${e}${gap}? 1 : 2`,
  optionalCall: (e, gap) => `(${e}${gap}?.("x"))`,
  comma: (e, gap) => `[${e}${gap}, b]`,
  closeParen: (e, gap) => `(${e}${gap})`,
  closeBracket: (e, gap) => `[b, ${e}${gap}]`,
  member: (e, gap) => `(${e})${gap}.other`,
  semicolon: (e, gap) => `${e}${gap}`,
  instanceof: (e, gap) => `${e}${gap}instanceof Function`,
  bitOr: (e, gap) => `${e}${gap}| 0`,
};
const typeArguments: Record<string, string> = {
  one: '<string>', two: '<string, number>', nested: '<Box<Box<string>>>', multiline: '<\n  string,\n  number\n>', arrow: '<(x: string) => void>',
};
const callees: Record<string, string> = { name: 'a', member: 'a.member', call: 'a.make()' };

// Functions compare by what they are, not by identity, because each output creates its own.
const shown = (value: unknown) => JSON.stringify(value, (_key, item) => (typeof item === 'function' ? `function ${item.name}` : item));

test('the rows that have to be covered are in the PICT table', () => {
  const rows = new Set(read(''));
  for (const row of read('.seed')) assert.ok(rows.has(row), row);
});

test('type arguments in front of a token that starts no operand are erased', async () => {
  for (const row of read('').slice(1)) {
    const [follower, argument, line, callee, extension] = row.split('\t');
    const expression = followers[follower](callees[callee] + typeArguments[argument], line === 'before' ? '\n  ' : ' ');
    const source = `${head}export const r = ${expression};\nexport const next = 1;\n`;
    const file = `input.${extension}`;
    const expected = shown((await load(reference(source, file))).r);
    const compiled = compile(source, { file, jsx: 'classic' });
    assert.deepEqual(compiled.diagnostics, [], row);
    for (const code of [bundle(source, file), compiled.code!]) {
      assert.doesNotMatch(code, /string|number|satisfies|\bas any\b/, `${row}\n${code}`);
      assert.equal(shown((await load(code)).r), expected, `${row}\n${code}`);
    }
  }
});

test('comparisons keep both operators', async () => {
  const expressions = [
    'a < b && c > d', 'a < b || c > d', '(a < b) ? c : d', 'a < b ? c > d : d', 'a < b > c', 'a<b>c', 'a < b > -d', 'a < b > +d',
    'a < b > !d', 'a < b > ~d', 'a < b > 1', 'a < b > "x"', 'a<b>=c', 'a<b>>d', 'a<b>>>d', 'a < b >= d', 'a < b == c > d',
    'a < b !== c > d', 'a < b | c > d', 'a < b & c > d', '[a < b, c > d]', 'a < b > typeof d', 'a < b > [d]', 'a < b ?? c',
  ];
  for (const values of ['1, b = 2, c = 3, d = 0', '3, b = 2, c = 0, d = 1']) {
    for (const expression of expressions) {
      const source = `let a: any = ${values.replaceAll('=', ': any =').replace(/^(\d)/, '$1')};\nexport const r = ${expression};\n`;
      const expected = (await load(reference(source, 'input.ts'))).r;
      for (const code of [bundle(source, 'input.ts'), compile(source).code!]) {
        assert.deepEqual((await load(code)).r, expected, `${expression}\n${code}`);
      }
    }
  }
});

test('a line break behind the type arguments ends the statement where TypeScript ends it', async () => {
  for (const next of ['log.push(1)', '"text"', '!b', '++n', '--n', '{ log.push(2) }', '7', '[1].length', 'let z = 3; log.push(z)', 'if (b) log.push(4)']) {
    const source = `const log: any[] = []; let n: any = 1; const a: any = [5, 6], b: any = 1;\nlet r: any;\nr = a<string>\n${next}\nexport { r, n, log };\n`;
    const expected = await load(reference(source, 'input.ts'));
    for (const code of [bundle(source, 'input.ts'), compile(source).code!]) {
      const actual = await load(code);
      assert.deepEqual([actual.r, actual.n, actual.log], [expected.r, expected.n, expected.log], `${next}\n${code}`);
    }
  }
});

test('JavaScript with JSX has no type arguments, so `<` and `>` stay comparisons', async () => {
  const head = 'let a = 3, b = 2, c = 1, n = 0; const f = (...values) => values.length;\n';
  for (const expression of [
    'a < b >\n[0]', 'a < b >\n++n', 'a < b >\n--n', 'a < b >\n0', 'a < b >\n"text"', 'a < b >\n!c', 'a < b >\nc', 'a < b >\n(c)', 'a < b > (c)',
    'f(a < b, c > (a))', 'f(a < b, c >\n[0])', 'a < b >\n{}', 'a < b >\n`1`', 'f(a) < b >\n[0]', '[a][0] < b > (c)', 'a < b == c', 'a < b ? c : n',
  ]) {
    const body = `${head}export const r = ${expression};\nexport { n };\n`;
    const expected = await load(body);
    for (const extra of ['', 'export const view = () => <i/>;\n']) {
      for (const code of [bundle(body + extra, 'input.jsx'), compile(body + extra, { file: 'input.jsx', jsx: 'classic' }).code!]) {
        const actual = await load(code.replace(/^import .* from "react\/jsx-runtime";$/m, 'const _jsx = 0;'));
        assert.deepEqual([actual.r, actual.n], [expected.r, expected.n], `${expression}\n${code}`);
      }
    }
  }
});

test('a line break ends no statement inside of an expression', async () => {
  // TypeScript refuses these, and the bundler does no type check. It must not turn them into broken JavaScript.
  for (const expression of [
    '(a < b >\n0)', 'f(a < b, c >\n0)', '(a < b >\n!c)', 'c ? a < b >\n0 : 2', '[a < b >\n0]', '`${a < b >\n0}`', '(a < b >\nc)', '[a < b >\n"text"]',
    '(a < b >\n++n)', 'f(a < b >\n~c, a < b >\n{})',
  ]) {
    const body = `= 3, b = 2, c = 1, n = 0;\nconst f = (...values) => values.length;\nlet m = 0;\nif (a < b >\n0) { m = 1 }\nwhile (a < b >\nc) { m = 2; break }\nexport const r = ${expression};\nexport { m, n };\n`;
    const expected = await load(`let a ${body}`);
    for (const file of ['input.ts', 'input.tsx']) {
      const code = bundle(`let a: any ${body}`, file);
      const actual = await load(code);
      assert.deepEqual([actual.r, actual.m, actual.n], [expected.r, expected.m, expected.n], `${file} ${expression}\n${code}`);
    }
  }
  // The body of a function starts anew, so a line break ends a statement there, whatever is around the function.
  const nested = 'const log: any[] = []; const a: any = 1;\nlog.push([() => {\n  const x = a<string>\n  log.push(2)\n  return x\n}].map(f => f()), `${(() => { const x = a<string>\n log.push(3)\n return x })()}`);\nexport { log };\n';
  const expected = await load(reference(nested, 'input.ts'));
  for (const file of ['input.ts', 'input.tsx']) assert.deepEqual((await load(bundle(nested, file))).log, expected.log, file);
});

test('`==` and `===` right behind the type arguments are no part of `>=`', async () => {
  for (const [expression, plain] of [
    ['a<string>===a', 'a === a'], ['a<string>==b', 'a == b'], ['a<string>===b', 'a === b'], ['a<Box<string>>===a', 'a === a'], ['[a<string>===a, a<number>==b]', '[a === a, a == b]'],
  ]) {
    const expected = (await load(reference(`${head}export const r = ${plain};\n`, 'input.ts'))).r;
    for (const file of ['input.ts', 'input.tsx']) {
      const code = bundle(`${head}export const r = ${expression};\n`, file);
      assert.deepEqual((await load(code)).r, expected, `${file} ${expression}\n${code}`);
    }
  }
});
