import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { minifyCode } from '../dist/index.mjs';

const values = {
  groups: '(1)+(2)',
  doubleQuotes: '"1"+"2"',
  singleQuotes: "'a'+'b'",
  escaped: String.raw`"one \"two\" and three"`,
  decimal: '1.5',
  identifier: 'Infinity',
  conditional: 'false ? 7 : 2',
  comma: '4, 3',
  negative: '-2',
  logical: '0 || 3',
  power: '2 ** 3',
  shift: '8 >> 1',
};

const contexts = {
  multiply: '3 * VALUE',
  subtract: '7 - VALUE',
  add: 'VALUE + 4',
  divide: 'VALUE / 3',
  powerBase: 'VALUE ** 2',
  powerExponent: '2 ** VALUE',
  unary: '!VALUE',
  compare: 'VALUE > 2',
  shift: '1 << VALUE',
  nullish: 'VALUE ?? 42',
  branch: 'VALUE ? 1 : 2',
  call: 'Math.max(0, VALUE)',
  member: 'VALUE.toString()',
};

test('define preserves the value of each operand across precedence and associativity boundaries', () => {
  const table = readFileSync(new URL('./define-precedence.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/);
  assert.equal(table.shift(), 'Value\tContext\tKey\tMode');
  assert.ok(table.length >= Object.keys(values).length * Object.keys(contexts).length);
  for (const row of table) {
    const [value, context, key, mode] = row.split('\t');
    const name = key === 'plain' ? 'FLAG' : 'env.FLAG';
    const options = mode === 'default' ? {} : { whitespace: false, syntax: false, identifiers: false };
    const input = 'return ' + contexts[context] + ';';
    const expected = new Function('VALUE', input)(new Function('return (' + values[value] + ');')());
    const code = minifyCode(input.replace('VALUE', name), { ...options, define: { [name]: values[value] } });
    assert.equal(new Function(code)(), expected, row + ' emitted ' + code);
  }
});

test('define preserves statement boundaries when grouping introduces a leading parenthesis', () => {
  for (const value of ['(1)+(2)', '"a"+"b"', '1 + 2']) {
    const code = minifyCode('const n = 1\nFLAG\nreturn n', { define: { FLAG: value } });
    assert.equal(new Function(code)(), 1, code);
  }
  const guarded = minifyCode('let n = 0; if (false)\nFLAG; return n', {
    define: { FLAG: '(n = 1)+(2)' }, identifiers: false, syntax: false,
  });
  assert.equal(new Function(guarded)(), 0, guarded);
  const template = minifyCode('return `value=${\nFLAG}`;', { define: { FLAG: '(1)+(2)' } });
  assert.equal(new Function(template)(), 'value=3', template);
});

test('define checks the entire value before omitting parentheses', () => {
  assert.equal(minifyCode('f(FLAG);', { define: { FLAG: '42 ' } }), 'f((42 ));');
});

test('define keeps single string tokens, numbers and names compact', () => {
  for (const value of ['""', "'hi'", values.escaped, '42', 'debugMode', 'process.env.NODE_ENV']) {
    assert.equal(minifyCode('f(FLAG);', { define: { FLAG: value } }), 'f(' + value + ');');
  }
});
