import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { minify } from '../dist/index.mjs';

// 記号の長さの判定を誤ると、記号が分割か結合されて構文か値が変わる
const binary = ['===', '!==', '==', '!=', '>>>', '>>', '<<', '>=', '<=', '>', '<', '**', '*', '&&', '||', '??', '&', '|', '^', '+', '-', '/', '%'];
const assignment = ['>>>=', '<<=', '>>=', '**=', '&&=', '||=', '??=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '='];

const run = code => vm.runInNewContext(code);
const check = (source, label = source) => {
  const { code } = minify(source, { module: false });
  assert.deepEqual(run(code), run(source), `${label} => ${code}`);
};

test('every binary and assignment punctuator keeps its meaning', () => {
  for (const [a, b] of [[7, 2], [-8, 1], [0, 3]]) {
    for (const op of binary) check(`var a = ${a}, b = ${b}; String([a ${op} b, a${op}b, a ${op} -b, a ${op} +b])`);
    for (const op of assignment) check(`var a = ${a}, b = ${b}; a ${op} b; String(a)`);
  }
});

test('one, two and three byte punctuators next to each other', () => {
  for (const source of [
    'var a = 1; String([a++ + ++a, a-- - --a, !a, !!a, ~a])',
    'var f = (...x) => x.length; String(f(...[1, 2], ...[3]))',
    'var o = null; String([o?.a, o ?? 1, true ?.5 : 0, 1 ? .25 : 0])',
    'var a = 1; String([a?.toString?.(), [.5, 1.5]])',
    'var re = 4; re /= 2; String([re, /=/.test("="), re % 2])',
  ]) check(source);
});

test('a punctuator at the very end of the input', () => {
  for (const source of ['1;', 'var a=1;a++', 'var a=1;a--', '(1)', 'String([1])', '{}']) check(source);
});
