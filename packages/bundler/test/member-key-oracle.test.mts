import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { bundle } from '../dist/index.mjs';

// Every combination of what may stand before a bracket, inside it and around it. The syntax tree of TypeScript tells
// whether `k` is assigned; an assignment must keep its write trap, whatever stands around it.

const befores = [
  '', 'y\n', 'let z\n', 'let z // o\n', 'let z /* o\n */ ', '{ } ', '{ }\n', 'if (y) ', 'if\n(y) ', 'if // o\n(y) ', 'if /* o */ (y) ', 'if\f(y) ', 'if (y)\v',
  'if (f(0)) ', 'if (y) ; else ', 'while (y) ', 'for (;y;) ', 'for (const v of o) ', 'do ; while (y) ', 'l: ', 'y = ', 'y = "[" + ', 'y ? 0 : ',
];
const objects = [
  '', 'o', 'o ', 'o\f', 'o\n', 'o /* c */ ', 'o // c\n', '(o)', '\n(o)', 'f(0)', 'f("(")', 'f(f(o))', 'f(o)[0]', 'o.if', 'o.if(0)', 'this', 'o.p[0]', '"s"', '/x/g', '`t`', 'new f',
];
const keys = ['k', '(k)', '0, k', '"a" + k', "'[' + k", '"it\'s [" + k', '[k]', 'y[k]', '{ k }', '`${k}`', '...[k]', '{ a: k }'];
const arounds: Array<(target: string) => string> = [
  (t) => `${t} = v;`, (t) => `${t} += 1;`, (t) => `[${t}] = v;`, (t) => `[y, ${t}] = v;`, (t) => `({ a: ${t} } = v);`,
  (t) => `for (${t} of v) ;`, (t) => `[${t}, 1];`, (t) => `o[${t}] = v;`,
];

function assignsK(source: ts.SourceFile): boolean {
  let found = false;
  const target = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) found ||= node.text === 'k';
    else if (ts.isParenthesizedExpression(node) || ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) target(node.expression);
    else if (ts.isArrayLiteralExpression(node)) node.elements.forEach(target);
    else if (ts.isObjectLiteralExpression(node)) node.properties.forEach(target);
    else if (ts.isPropertyAssignment(node)) target(node.initializer);
    else if (ts.isShorthandPropertyAssignment(node)) target(node.name);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) target(node.left);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) target(node.left);
    if (ts.isForOfStatement(node)) target(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function isValid(body: string): boolean {
  try {
    new Function('k', 'o', 'f', 'v', 'y', `"use strict";\n${body}`);
    return true;
  } catch {
    return false;
  }
}

test('an assignment to an imported name keeps its write trap in every surrounding', () => {
  let writes = 0;
  let reads = 0;
  let trappedReads = 0;
  const lost: string[] = [];
  for (const before of befores) {
    // Many small bodies in one bundle cost little, and a module of its own keeps them apart.
    const files: Record<string, string> = { 'dep.mjs': 'export const k = 1;\n' };
    const cases = new Map<string, string>();
    for (const object of objects) {
      for (const key of keys) {
        for (const around of arounds) {
          const body = before + around(`${object}[${key}]`);
          if (!cases.has(body) && isValid(body)) cases.set(body, `m${cases.size}.mjs`);
        }
      }
    }
    for (const [body, name] of cases) files[name] = `import { k } from "./dep.mjs";\nexport function run_${name.slice(1, -4)}(o, f, v, y) {\n${body}\n}\n`;
    files['entry.mjs'] = [...cases.values()].map((name, i) => `import { run_${i} } from "./${name}"; globalThis.r${i} = run_${i};`).join('\n');
    const { code } = bundle({ entry: 'entry.mjs', files, treeshake: false });
    const starts = [...cases.values()].map((_, i) => code.indexOf(`function run_${i}(`));
    let i = 0;
    for (const body of cases.keys()) {
      assert.ok(starts[i] >= 0, `no function for: ${body}`);
      const trapped = code.slice(starts[i], starts[i + 1]).includes('__esmW(');
      i++;
      if (assignsK(ts.createSourceFile('a.js', body, ts.ScriptTarget.ESNext, false))) {
        writes++;
        if (!trapped) lost.push(body);
      } else {
        reads++;
        if (trapped) trappedReads++;
      }
    }
  }
  assert.deepEqual(lost, [], `${lost.length} of ${writes} assignments lost their trap`);
  assert.ok(writes > 500 && reads > 30000, `${writes} assignments, ${reads} reads`);
  // A trap around a read is harmless. It stays where a line break, a comment or a nested call leaves the bracket open.
  assert.ok(trappedReads < reads / 2, `${trappedReads} of ${reads} reads have a trap`);
  if (process.env.PULSEC_TEST_STATS) console.log({ writes, reads, trappedReads });
});
