import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { compile } from '../dist/compiler.mjs';

const ts = createRequire(import.meta.url)('typescript');

const transpile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }, fileName: 'x.ts',
}).outputText;

// 出力を script として実行し、名前の値(enum や namespace のオブジェクト)を比べる
function evaluate(code) {
  const context = vm.createContext({ o: x => x, m: 7 });
  const script = code.replace(/^export \{\};?$/gm, '').replace(/^export /gm, '') +
    '\n;JSON.stringify([typeof A === "undefined" || A, typeof B === "undefined" || B, typeof N === "undefined" || N, typeof r === "undefined" || r])';
  return vm.runInContext(script, context);
}

function sameAsTypeScript(source, label = source) {
  const result = compile(Buffer.from(source), { file: 'x.ts' });
  assert.equal(evaluate(result.code), evaluate(transpile(source)), label);
  return result.backend;
}

function build([root, member, use, place, exported, constant]) {
  const head = `${exported === 'yes' ? 'export ' : ''}${constant === 'yes' ? 'const ' : ''}enum`;
  const value = { number: '5', string: "'s'", fraction: '0.5', absent: '5' }[member];
  const name = member === 'absent' ? 'zz' : 'a';
  const reference = { direct: `A.${name}`, operator: `A.${name} << 8 | A.${name}`, chained: `A.${name}` }[use];
  const tail = use === 'chained' ? ', y = x + 1, z = y | A.a' : '';
  const declaration = `${head} A { a = ${value} }\n`;
  const rootSource = {
    once: declaration, forward: '', missing: '',
    twice: declaration + `${head} A { q = 1 }\n`,
    namespace: declaration + `${exported === 'yes' ? 'export ' : ''}namespace A { export const w = 1 }\n`,
  }[root];
  // 文字列を参照する member は数値の続きを持てないので、chained は参照の直後で終える
  const body = `${head} B { x = ${reference}${member === 'string' ? '' : tail} }\n`;
  const after = root === 'forward' ? declaration : '';
  const inner = body.replace(/^export /, '');
  const placed = {
    module: body,
    namespace: `namespace N { export ${inner} }\n`,
    function: `function g() { ${inner} return B; }\nconst r = g();\n`,
    shadowed: `function g(A: any) { ${inner} return B; }\nconst r = g({ a: 9, zz: 9 });\n`,
  }[place];
  return rootSource + placed + after;
}

const rows = readFileSync(new URL('./compiler-cross-enum.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1)
  .map(row => row.split('\t'));

test('a reference to a member of an earlier enum matches TypeScript or is left to another backend', () => {
  let folded = 0;
  for (const row of rows) {
    const [root, member, , place] = row;
    const source = build(row);
    // 未宣言の root は他ファイルの値として書き出す既存の経路で、今回の対象外
    if (root === 'missing') continue;
    // 前方参照などは、fallback 側の出力がもともと TypeScript と一致しないので backend だけを確かめる
    if (root !== 'once') {
      const result = compile(Buffer.from(source), { file: 'x.ts' });
      assert.notEqual(result.backend, 'pulse', source);
      continue;
    }
    const native = member === 'number' && place === 'module';
    if (native) {
      assert.equal(sameAsTypeScript(source), 'pulse', source);
      folded++;
    } else if (member === 'number' || member === 'fraction') {
      assert.notEqual(compile(Buffer.from(source), { file: 'x.ts' }).backend, 'pulse', source);
    }
  }
  assert.ok(folded >= 3, `only ${folded} folded cases`);
});

test('folds the key code combinations of VS Code', () => {
  const source = 'const enum AsciiCode { a = 97, f = 102, s = 115, w = 119 }\n' +
    'const enum AsciiCodeCombo { fa = AsciiCode.a << 8 | AsciiCode.f, sw = AsciiCode.w << 8 | AsciiCode.s }\n';
  const result = compile(Buffer.from(source), { file: 'x.ts' });
  assert.equal(result.backend, 'pulse');
  assert.match(result.code, /\["fa"\]=24934\]/);
  assert.match(result.code, /\["sw"\]=30579\]/);
});

test('a member of the enum itself hides an earlier enum of the same name', () => {
  // 先に member がある場合は native で畳まない
  const hidden = compile(Buffer.from('enum A { a = 1 }\nenum B { A = 2, x = A.a }\n'), { file: 'x.ts' });
  assert.notEqual(hidden.backend, 'pulse');
  sameAsTypeScript('enum A { a = 1 }\nenum B { x = A.a, A = 2 }\n');
});

test('members beyond the kept capacity are declined, not misread', () => {
  const members = Array.from({ length: 200 }, (_, i) => `m${i} = ${i * 3}`).join(', ');
  const early = `enum A { ${members} }\nenum B { x = A.m127 }\n`;
  assert.equal(sameAsTypeScript(early), 'pulse');
  assert.notEqual(sameAsTypeScript(`enum A { ${members} }\nenum B { x = A.m128 }\n`), 'pulse');
});

test('a property key named like an exported namespace variable is not a use of it', () => {
  for (const body of [
    'export function g() { return { s: m }; }\nexport const r = g();',
    'export function g() { return { q: 1,\n\t\ts: m }; }\nexport const r = g();\nexport const t = s + 1;',
    'export const r = (({ s: z }: { s: number }) => z + s)({ s: 4 });',
  ]) {
    const source = `namespace N {\nexport const s = 1;\n${body}\n}\n`;
    assert.equal(sameAsTypeScript(source), 'pulse', source);
  }
});

test('words followed by a colon that may be uses or declarations still match TypeScript', () => {
  for (const body of [
    'export const r = m ? s : 2;',
    'export function g(a: number, s: number): number { return s; }\nexport const r = g(1, 5) + s;',
    'export const r = o(0, m ? s : 2);',
  ]) sameAsTypeScript(`namespace N {\nexport const s = 1;\n${body}\n}\n`);
});

test('a const enum inside a namespace beside a same-named key stays native', () => {
  const source = 'export namespace N {\nexport const count = o(0);\nconst enum Phase {}\n' +
    'export function f() { return { count: m }; }\n}\n';
  assert.equal(sameAsTypeScript(source), 'pulse');
});

test('case comma expressions ending in an exported namespace variable are never misclassified as property keys', () => {
  for (const body of [
    'export function f() { switch (1) { case 0, s: return 42; default: return 0; } }\nexport const r = f();',
    'export function f() { switch (1) { case sideEffect(), s: return 42; default: return 0; } }\nexport const r = f();',
  ]) {
    const source = `namespace N {\nexport const s = 1;\n${body}\n}\n`;
    const result = compile(Buffer.from(source), { file: 'x.ts' });
    assert.notEqual(result.backend, 'pulse', 'must decline case comma expression referencing namespace export');
    assert.match(result.code, /\bN\.s\b/, 'output must rewrite s to N.s');
  }
  // Parameter shadowing + case comma expression must not cancel word/read counts.
  const shadowed = 'namespace N {\nexport const s = 1;\nexport function f(s: number) { switch (1) { case 0, s: return 42; default: return 0; } }\nexport const r = f(5);\n}\n';
  assert.notEqual(sameAsTypeScript(shadowed), 'pulse');
});
