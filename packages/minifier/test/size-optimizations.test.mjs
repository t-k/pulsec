import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { minify } from '../src/index.mjs';

function checkModuleSyntax(code) {
  const tmp = path.join(os.tmpdir(), `pulsec-min-check-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(tmp, code, 'utf8');
  try {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  } finally {
    fs.unlinkSync(tmp);
  }
}

function evalScript(code) {
  return new Function(code)();
}

test('scope-based 1-char local reuse after >70 top-level module bindings', () => {
  const lines = [];
  for (let i = 0; i < 80; i++) {
    lines.push(`const topVar_${i} = ${i + 1};`);
  }
  lines.push(`
function computeAlpha(firstArg, secondArg) {
  const localSum = firstArg + secondArg + topVar_0 + topVar_75;
  return localSum * 2;
}
function computeBeta(thirdArg, fourthArg) {
  const localDiff = thirdArg - fourthArg + topVar_1;
  const nested = (innerArg) => innerArg + localDiff + topVar_79;
  return nested(thirdArg);
}
export { computeAlpha, computeBeta };
`);
  const src = lines.join('\n');
  const out = minify(src, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
  checkModuleSyntax(out);

  // Extract the two function definitions and verify their parameters/locals use 1-char names
  const fnMatches = [...out.matchAll(/function\s+[A-Za-z_$][\w$]*\(([^)]*)\)\{([^}]+)\}/g)];
  assert.equal(fnMatches.length, 2, out);
  for (const m of fnMatches) {
    const params = m[1].split(',').filter(Boolean);
    assert.equal(params.length, 2, m[0]);
    for (const p of params) {
      assert.equal(p.length, 1, `expected 1-char param, got ${p} in ${m[0]}`);
    }
  }

  // Verify semantic equivalence by stripping export and running both
  const runSrc = src.replace(/export\s*\{[^}]+\};?/, 'return [computeAlpha(10, 20), computeBeta(50, 7)];');
  const runOut = out.replace(/export\{([^}]+)\};?/, (_, spec) => {
    const map = {};
    for (const part of spec.split(',')) {
      const [local, exp] = part.split(' as ');
      map[exp || local] = local;
    }
    return `return [${map.computeAlpha}(10, 20), ${map.computeBeta}(50, 7)];`;
  });
  assert.deepEqual(evalScript(runOut), evalScript(runSrc));
});

test('scope-based reuse never shadows live outer refs (fast-tab and slow-tab) across nested closures', () => {
  const lines = [];
  for (let i = 0; i < 90; i++) {
    lines.push(`var outer_${i} = ${i * 3 + 1};`);
  }
  // Function captures both a fast-tab outer (outer_0) and a slow-tab outer (outer_85) in a grandchild closure,
  // while declaring many locals in both middle and inner scopes.
  lines.push(`
function wrapper(p1, p2, p3, p4) {
  let mid1 = p1 + 1;
  let mid2 = p2 + 2;
  let mid3 = p3 + 3;
  let mid4 = p4 + 4;
  function inner(q1, q2, q3) {
    const r1 = q1 + outer_0 + outer_85;
    const r2 = q2 + mid1 + mid2 + mid3 + mid4;
    return r1 + r2 + q3;
  }
  return inner(p1, p2, p3) + p4;
}
return wrapper(5, 6, 7, 8);
`);
  const src = lines.join('\n');
  const out = minify(src, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
  assert.equal(evalScript(out), evalScript(src));

  // Also test in module mode where outer_0..outer_89 are all mangled (not pinned)
  const modSrc = src.replace('return wrapper(5, 6, 7, 8);', 'export { wrapper };');
  const modOut = minify(modSrc, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
  checkModuleSyntax(modOut);
  const runMod = modOut.replace(/export\{([^}]+)\};?/, (_, spec) => {
    const [local] = spec.split(' as ');
    return `return ${local}(5, 6, 7, 8);`;
  });
  assert.equal(evalScript(runMod), evalScript(src));
});

test('adjacent var/let/const declarations merge across 3+ statements, multi-line initializers, and ASI', () => {
  const src1 = `
var a = {
  x: 1,
  y: 2
};
var b = null;
var c = 1, d = 2;
var e = 3;
var f = 4;
return [a.x, a.y, b, c, d, e, f];
`;
  const out1 = minify(src1, { module: false, whitespace: true, syntax: true, identifiers: false }).code;
  assert.equal((out1.match(/\bvar\b/g) || []).length, 1, out1);
  assert.deepEqual(evalScript(out1), evalScript(src1));

  // ASI-separated var declarations
  const src2 = `
var alpha = 1
var beta = 2
var gamma = 3
var delta = 4
return alpha + beta + gamma + delta
`;
  const out2 = minify(src2, { module: false, whitespace: true, syntax: true, identifiers: false }).code;
  assert.equal((out2.match(/\bvar\b/g) || []).length, 1, out2);
  assert.equal(evalScript(out2), evalScript(src2));

  // Must NOT merge var inside braceless if with subsequent var
  const src3 = `
var flag = false;
if (flag)
  var x = 1;
var y = 2;
return [typeof x, y];
`;
  const out3 = minify(src3, { module: false, whitespace: true, syntax: true, identifiers: false }).code;
  assert.deepEqual(evalScript(out3), evalScript(src3));

  // Must NOT merge export const declarations
  const src4 = `export const a = 1;\nexport const b = 2;\n`;
  const out4 = minify(src4, { module: true, whitespace: true, syntax: true, identifiers: false }).code;
  checkModuleSyntax(out4);
  assert.equal((out4.match(/\bexport const\b/g) || []).length, 2, out4);

  // Must NOT merge across legal comment
  const src5 = `var a = 1;\n/*! legal */\nvar b = 2;\nreturn a + b;`;
  const out5 = minify(src5, { module: false, whitespace: true, syntax: true, identifiers: false, legalComments: 'inline' }).code;
  assert.equal(evalScript(out5), 3);
  assert.ok(out5.includes('/*! legal */'), out5);
});

test('removes unnecessary top-level newlines while preserving ASI-required newlines', () => {
  const src = `
function f1(x) {
  return x + 1;
}
function f2(y) {
  return f1(y) * 2;
}
class Box {
  constructor(v) {
    this.v = v;
  }
}
var base = 10;
export { f1, f2, Box, base };
`;
  const out = minify(src, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
  checkModuleSyntax(out);
  assert.equal(out.includes('\n'), false, `expected 0 newlines, got: ${JSON.stringify(out)}`);

  // ASI-required newlines after expression-ending `}` MUST be preserved
  for (const asiMod of [
    'const f = () => {}\nconst g = 1\nexport { f, g }',
    'const f = function() {}\nconst g = 1\nexport { f, g }',
    'const C = class {}\nconst g = 1\nexport { C, g }',
    'const o = { a: 1 }\nconst g = 1\nexport { o, g }',
    'const a = 1\nexport { a }\nconst b = 2\nexport { b }',
  ]) {
    const m = minify(asiMod, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
    checkModuleSyntax(m);
  }
});
