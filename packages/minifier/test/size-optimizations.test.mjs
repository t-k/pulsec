import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { minify } from '../dist/index.mjs';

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

test('destructuring default params, declarations, and assignments do not deopt enclosing scopes', () => {
  // 1. Destructured default param in a top-level function inside an IIFE must not deopt the IIFE scope
  const iifeSrc = `
return (function(requireArg) {
  var versionMajorMinor = "6.0";
  var emptyArray = [];
  function firstDefined(arrayArg, callbackArg) {
    if (arrayArg !== undefined) {
      for (let idx = 0; idx < arrayArg.length; idx++) {
        const res = callbackArg(arrayArg[idx], idx);
        if (res) return res;
      }
    }
    return undefined;
  }
  function getSubPattern(spec, { singleFrag, doubleFrag: renamedFrag } = { singleFrag: "a", doubleFrag: "b" }) {
    const localPrefix = versionMajorMinor + spec;
    function nestedHelper(innerParam) {
      const innerLocal = innerParam + singleFrag + renamedFrag;
      return innerLocal;
    }
    return nestedHelper(localPrefix);
  }
  function withDestructDecl(inputObj, extraParam) {
    const { alpha, beta: renamedBeta } = inputObj;
    const computedValue = extraParam + alpha + renamedBeta;
    return computedValue;
  }
  function withDestructAssign(inputObj) {
    let targetA = 0, targetB = 0, targetC = 0;
    ({ targetA, targetB = 10, nested: { targetC } } = inputObj);
    return targetA + targetB + targetC;
  }
  return [
    firstDefined([0, 3, 5], x => x > 2 ? x : undefined),
    getSubPattern(":", undefined),
    getSubPattern(":", { singleFrag: "X", doubleFrag: "Y" }),
    withDestructDecl({ alpha: 2, beta: 4 }, 10),
    withDestructAssign({ targetA: 1, nested: { targetC: 5 } }),
    emptyArray.length,
    typeof requireArg
  ];
})(null);
`;
  const iifeOut = minify(iifeSrc, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
  assert.deepEqual(evalScript(iifeOut), evalScript(iifeSrc));
  for (const name of [
    'versionMajorMinor', 'emptyArray', 'firstDefined', 'getSubPattern',
    'localPrefix', 'nestedHelper', 'innerParam', 'innerLocal',
    'inputObj', 'extraParam', 'computedValue', 'targetA', 'targetB', 'targetC',
  ]) {
    assert.ok(!iifeOut.includes(name) || name.startsWith('target'), `expected ${name} to be mangled in:\n${iifeOut}`);
  }
  // Shorthand destructuring assignment expands to `targetA:<mangled>` and still mangles the binding
  assert.ok(!iifeOut.includes('let targetA'), iifeOut);

  // 2. Module top-level declarations are still mangled when a function has a destructured default param
  const modSrc = `
var topSecretHelper = (x) => x * 2;
function parseSpec(base, { left, right } = { left: 1, right: 2 }) {
  const combined = topSecretHelper(base) + left + right;
  return combined;
}
export { parseSpec };
`;
  const modOut = minify(modSrc, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
  checkModuleSyntax(modOut);
  assert.ok(!modOut.includes('topSecretHelper'), modOut);
  assert.ok(!modOut.includes('combined'), modOut);
});

test('complex-param destructuring preserves contextual keyword and undefined bindings while mangling body', () => {
  const src = `
const get = 100;
function fn({ get, set, x: undefined }) {
  const localSum = get + set + (undefined ?? 0);
  return localSum;
}
const arrow = ({ a, b: aliasB }) => {
  const doubled = a + aliasB;
  return doubled;
};
class Box {
  method({ width, height }) {
    const areaValue = width * height;
    return areaValue;
  }
}
return [get, fn({ get: 1, set: 2, x: 3 }), arrow({ a: 4, b: 5 }), new Box().method({ width: 6, height: 7 })];
`;
  const out = minify(src, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
  assert.deepEqual(evalScript(out), evalScript(src));
  for (const name of ['localSum', 'doubled', 'areaValue']) {
    assert.ok(!out.includes(name), `expected ${name} to be mangled in:\n${out}`);
  }
});

test('IIFE and callback bodies merge adjacent declarations and strip trailing semicolons without breaking for(;;)', () => {
  const src = `
return (function() {
  var firstVar = 1;
  var secondVar = 2;
  var thirdVar = 3;
  let acc = 0;
  for (;;) {
    acc += firstVar + secondVar + thirdVar;
    break;
  }
  const list = [1, 2, 3].map((item) => {
    const baseVal = item * 2;
    const nextVal = baseVal + 1;
    if (nextVal < 0) ;
    return nextVal;
  });
  return [acc, list];
})();
`;
  const out = minify(src, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
  assert.deepEqual(evalScript(out), evalScript(src));
  assert.equal((out.match(/\bvar\b/g) || []).length, 1, `expected var decls merged in IIFE: ${out}`);
  assert.equal((out.match(/\bconst\b/g) || []).length, 2, `expected const decls merged in callback: ${out}`);
  assert.ok(out.includes('for(;;)'), `for(;;) must be preserved: ${out}`);
  assert.ok(!out.includes(';}'), `trailing semicolons before } should be stripped: ${out}`);
});

test('MIN-1: computed-key destructuring in for-of and block does not shadow outer binding', () => {
  const src = `
return (function() {
  let keyVar = "alpha";
  const propName = "beta";
  let total = 0;
  for (const { [keyVar]: val } of [{ alpha: 10 }, { alpha: 20 }]) {
    total += val;
  }
  {
    const { [propName]: extracted } = { beta: 12 };
    total += extracted;
  }
  return total;
})();
`;
  const out = minify(src, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
  assert.equal(evalScript(out), 42, `unexpected output:\n${out}`);
  assert.ok(!out.includes('keyVar'), `expected keyVar to be mangled in:\n${out}`);
  assert.ok(!out.includes('propName'), `expected propName to be mangled in:\n${out}`);

  const modSrc = `
export function run(items, obj) {
  let keyVar = "alpha";
  const propName = "beta";
  let total = 0;
  for (const { [keyVar]: val } of items) {
    total += val;
  }
  {
    const { [propName]: extracted } = obj;
    total += extracted;
  }
  return total;
}
`;
  const modOut = minify(modSrc, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
  checkModuleSyntax(modOut);
  assert.ok(!modOut.includes('keyVar'), `expected keyVar to be mangled in:\n${modOut}`);
  assert.ok(!modOut.includes('propName'), `expected propName to be mangled in:\n${modOut}`);
  const runMod = modOut.replace(/^export\s+/, '') + ';return run([{alpha:10},{alpha:20}],{beta:12});';
  assert.equal(evalScript(runMod), 42, `unexpected module output:\n${modOut}`);
});

test('MIN-2: direct eval in default parameter deopts default-body var bindings', () => {
  const src = `
function f(p = eval("var a = 42")) {
  var a;
  return a;
}
function h(a = 1, p = eval("a = 42")) {
  var a;
  return a;
}
const g = (b = 2, p = eval("b = 99")) => {
  var b;
  return b;
};
return [f(), h(), g()];
`;
  const out = minify(src, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
  assert.deepEqual(evalScript(out), evalScript(src), `unexpected output:\n${out}`);
  assert.deepEqual(evalScript(out), [undefined, 42, 99], `unexpected values:\n${out}`);
  assert.ok(out.includes('var a'), `expected body var a to stay unmangled in:\n${out}`);
  assert.ok(out.includes('var b'), `expected body var b to stay unmangled in:\n${out}`);

  const modSrc = `export function f(p = eval("var a = 42")) { var a; return a; }`;
  const modOut = minify(modSrc, { module: true, whitespace: true, syntax: true, identifiers: true }).code;
  checkModuleSyntax(modOut);
  assert.ok(modOut.includes('var a'), `expected body var a to stay unmangled in:\n${modOut}`);
});

test('MIN-3: sloppy-mode let identifier before reserved words is not merged as let declaration', () => {
  const cases = [
    `var let = "x", obj = { x: 1 }; let a = 1; let\nin obj; return a;`,
    `var let = "x", obj = { x: 1 }; let a = 1\nlet\nin obj\nreturn a;`,
    `var let = 1; let a = 2; let\nconst b = 3; return a + b;`,
    `var let = 1; let a = 2\nlet\nconst b = 3\nreturn a + b;`,
    `var let = 1; let a = 2; let\nfunction h() { return 4; } return a + h();`,
    `var let = 1; let a = 2\nlet\nfunction h() { return 4; }\nreturn a + h();`,
    `var let = "x", obj = { x: 1 }; let\nin obj; let b = 5; return b;`,
  ];
  for (const src of cases) {
    const out = minify(src, { module: false, whitespace: true, syntax: true, identifiers: false }).code;
    assert.equal(evalScript(out), evalScript(src), `syntax/eval mismatch for:\n${src}\nminified:\n${out}`);
    const outMangled = minify(src, { module: false, whitespace: true, syntax: true, identifiers: true }).code;
    assert.equal(evalScript(outMangled), evalScript(src), `mangled mismatch for:\n${src}\nminified:\n${outMangled}`);
  }
});
