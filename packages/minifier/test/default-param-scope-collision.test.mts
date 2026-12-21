import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { minify } from '../dist/index.mjs';

const MIN_OPTS = { whitespace: true, syntax: true, identifiers: true };

function runScript(code) {
  const script = new vm.Script(code);
  return structuredClone(script.runInNewContext({}));
}

function assertMinifiesEquivalently(src, callExpr, extraOpts = {}) {
  const opts = { ...MIN_OPTS, ...extraOpts };
  const out = minify(src, opts).code;
  // Must parse cleanly without SyntaxError
  new vm.Script(out);
  const expected = runScript(`${src}\n;${callExpr}`);
  const actual = runScript(`${out}\n;${callExpr}`);
  assert.deepEqual(actual, expected, `mismatch:\nSRC: ${src}\nOUT: ${out}`);
  return out;
}

test('Repro 1: function with default param, unused param, and body const', () => {
  const src = 'const K=9;function T(){return X(1)}function X(a1,b1=K,c1){const d1=2;return [a1,b1,d1]}';
  assertMinifiesEquivalently(src, 'T()');
});

test('Repro 2: IIFE with default param, unused params, body let and var', () => {
  const src = 'let gname0=10;function T(){return (function(pname1,pname2=5){let lname3=gname0;var lname4=6;return [6]})(1,2)}';
  assertMinifiesEquivalently(src, 'T()');
});

test('Solid 1.9 createComputation shape: unused options param + body const', () => {
  const src = `
const STALE = 1;
const Owner = { id: 42 };
function createComputation(fn, init, pure, state = STALE, options) {
  const c = {
    fn,
    state,
    updatedAt: null,
    owned: null,
    sources: null,
    sourceSlots: null,
    cleanups: null,
    value: init,
    owner: Owner,
    context: Owner ? Owner.context : null,
    pure
  };
  return [c.state, c.value, c.pure, c.owner.id];
}
function T() {
  return [
    createComputation(() => 1, 'init', true),
    createComputation(() => 2, 'init2', false, 2, { name: 'opt' })
  ];
}
`;
  assertMinifiesEquivalently(src, 'T()');
});

test('Arrow functions, class methods, and object methods with default params and unused params', () => {
  const src = `
const K = 7;
function g(v) { return v + 1; }
const arrowFn = (a1, b1 = K, c1) => {
  const d1 = g(a1);
  let d2 = b1 * 2;
  class LocalC { static v() { return d1 + d2; } }
  return [a1, b1, d1, d2, LocalC.v()];
};
class Box {
  method(a1, b1 = K, c1) {
    const d1 = g(a1);
    let d2 = b1 + 3;
    return [a1, b1, d1, d2];
  }
}
const obj = {
  m(a1, b1 = K, c1) {
    const d1 = g(a1);
    return [a1, b1, d1, d1];
  }
};
function T() {
  return [arrowFn(1), new Box().method(2), obj.m(3)];
}
`;
  assertMinifiesEquivalently(src, 'T()');
});

test('Uninitialized var in default-param function body does not alias unused parameter', () => {
  const src = `
function f(a1, b1 = 1, c1) {
  var d1;
  {
    var d2;
  }
  return [a1, b1, d1 === undefined, d2 === undefined];
}
function T() {
  return f(10, 20, 999);
}
`;
  assertMinifiesEquivalently(src, 'T()');
});

test('catch parameter never collides with top-level let/const/class in catch body', () => {
  const src = `
function g() { return 11; }
function T() {
  const out = [];
  try { throw new Error('x'); } catch (errUnused) {
    const localConst = g();
    out.push(localConst, localConst + 1);
  }
  try { throw new Error('y'); } catch (errUnused2) {
    let localLet = 5;
    localLet += 2;
    out.push(localLet);
  }
  try { throw new Error('z'); } catch (errUnused3) {
    class LocalErr {}
    out.push(typeof LocalErr);
  }
  return out;
}
`;
  assertMinifiesEquivalently(src, 'T()');
});

test('Destructuring params with default values and nested blocks inside default-param body', () => {
  const src = `
function f({ x = 1 }, y = 2, unusedZ) {
  const localA = x + y;
  {
    const innerB = localA * 2;
    return [localA, innerB];
  }
}
function T() {
  return [f({}), f({ x: 5 }, 10, 99)];
}
`;
  assertMinifiesEquivalently(src, 'T()');
});

test('Slow-table (>64 params) default-param function never collides with body lexical declarations', () => {
  const params = [];
  for (let i = 0; i < 72; i++) {
    params.push(i === 10 ? `p_${i} = 5` : `p_${i}`);
  }
  const src = `
function big(${params.join(', ')}) {
  const b0 = p_0 + p_10;
  let b1 = b0 + 1;
  const b2 = b1 + 2;
  return [b0, b1, b2];
}
function T() { return big(3); }
`;
  assertMinifiesEquivalently(src, 'T()');
});

test('Module mode: default-param and catch unused bindings never collide with body declarations', () => {
  const src = `
const STALE = 9;
function X(a1, b1 = STALE, c1) {
  const d1 = a1 + b1;
  try { throw 1; } catch (unusedErr) {
    const e1 = d1 + 1;
    return [d1, e1];
  }
}
export { X };
`;
  const out = minify(src, { ...MIN_OPTS, module: true }).code;
  // Strip export and execute to verify both syntax and runtime semantics
  const runSrc = src.replace(/export\s*\{[^}]+\};?/, 'X(1)');
  const runOut = out.replace(/export\{([^}]+)\};?/, (_, spec) => {
    const [local] = spec.split(' as ');
    return `${local}(1)`;
  });
  assert.deepEqual(runScript(runOut), runScript(runSrc), `module mismatch:\nOUT: ${out}`);
});

test('Deterministic randomized property test: 1,500 nested functions/arrows/catch/blocks with default & unused params', () => {
  // Deterministic xorshift32 PRNG
  let seed = 0x51f15e2d;
  function rand() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0);
  }
  function pick(arr) { return arr[rand() % arr.length]; }
  function chance(num, den) { return (rand() % den) < num; }

  let idCounter = 0;
  function fresh(prefix) { return `${prefix}_${idCounter++}`; }

  function genBlock(env, depth) {
    const stmts = [];
    const localEnv = [...env];
    const count = 1 + (rand() % 3);
    for (let s = 0; s < count; s++) {
      const kind = rand() % 7;
      if (kind === 0 || kind === 1) {
        const decl = pick(['const', 'let', 'var']);
        const name = fresh('l');
        const rhs = (decl === 'var' && chance(1, 3))
          ? ''
          : ` = ${localEnv.length > 0 && chance(2, 3) ? pick(localEnv) : (rand() % 11)}`;
        stmts.push(`${decl} ${name}${rhs};`);
        localEnv.push(name);
      } else if (kind === 2) {
        const name = fresh('C');
        stmts.push(`class ${name} { static v() { return ${rand() % 7}; } }`);
        localEnv.push(`${name}.v()`);
      } else if (kind === 3 && depth < 2) {
        // Nested block
        const inner = genBlock(localEnv, depth + 1);
        stmts.push(`{ ${inner.stmts.join(' ')} }`);
      } else if (kind === 4 && depth < 2) {
        // try / catch with possibly unused catch param + body let/const
        const errName = fresh('err');
        const useErr = chance(1, 3);
        const catchBody = genBlock(useErr ? [...localEnv, errName] : localEnv, depth + 1);
        const acc = fresh('c');
        stmts.push(`let ${acc} = 0; try { throw ${rand() % 5}; } catch (${errName}) { ${catchBody.stmts.join(' ')} ${acc} = ${useErr ? errName : (catchBody.expr)}; }`);
        localEnv.push(acc);
      } else if (kind === 5 && depth < 2) {
        // Nested arrow or function expression with default & unused params
        const fnRes = genCallableCall(localEnv, depth + 1);
        const resName = fresh('r');
        stmts.push(`const ${resName} = ${fnRes};`);
        localEnv.push(resName);
      } else {
        const name = fresh('v');
        const a = localEnv.length > 0 ? pick(localEnv) : 1;
        stmts.push(`const ${name} = (${a} || 0) + ${rand() % 5};`);
        localEnv.push(name);
      }
    }
    const expr = localEnv.length > 0
      ? `[${pick(localEnv)}, ${pick(localEnv)}].reduce((x, y) => (typeof x === 'number' ? x : 0) + (typeof y === 'number' ? y : 0), 0)`
      : '0';
    return { stmts, expr };
  }

  function genCallableCall(outerEnv, depth) {
    const paramCount = 1 + (rand() % 4);
    const params = [];
    const usedParams = [];
    let hasDefault = false;
    for (let p = 0; p < paramCount; p++) {
      const pname = fresh('p');
      const isDefault = chance(1, 2) || (p === paramCount - 1 && !hasDefault);
      if (isDefault) {
        hasDefault = true;
        const defVal = outerEnv.length > 0 && chance(1, 2) ? pick(outerEnv) : (1 + (rand() % 9));
        params.push(`${pname} = ${defVal}`);
      } else {
        params.push(pname);
      }
      // Deliberately leave ~50% of params unused in the body
      if (chance(1, 2)) usedParams.push(pname);
    }
    const bodyEnv = [...outerEnv, ...usedParams];
    const body = genBlock(bodyEnv, depth);
    const callArgs = [];
    const argCount = rand() % (paramCount + 1);
    for (let a = 0; a < argCount; a++) {
      callArgs.push(chance(1, 4) ? 'undefined' : String(1 + (rand() % 9)));
    }
    const style = rand() % 3;
    if (style === 0) {
      return `((${params.join(', ')}) => { ${body.stmts.join(' ')} return ${body.expr}; })(${callArgs.join(', ')})`;
    } else if (style === 1) {
      return `(function(${params.join(', ')}) { ${body.stmts.join(' ')} return ${body.expr}; })(${callArgs.join(', ')})`;
    } else {
      return `({ m(${params.join(', ')}) { ${body.stmts.join(' ')} return ${body.expr}; } }).m(${callArgs.join(', ')})`;
    }
  }

  const TOTAL = 1500;
  for (let i = 0; i < TOTAL; i++) {
    idCounter = 0;
    const g0 = fresh('g');
    const g1 = fresh('g');
    const call = genCallableCall([g0, g1], 0);
    const src = `const ${g0} = ${(rand() % 13) + 1}; let ${g1} = ${(rand() % 13) + 2}; function T() { return ${call}; }`;
    const out = minify(src, MIN_OPTS).code;
    let expected;
    let actual;
    try {
      new vm.Script(out);
    } catch (err) {
      assert.fail(`Case #${i} SyntaxError: ${err.message}\nSRC: ${src}\nOUT: ${out}`);
    }
    expected = runScript(`${src}; T()`);
    actual = runScript(`${out}; T()`);
    assert.deepEqual(actual, expected, `Case #${i} semantic mismatch:\nSRC: ${src}\nOUT: ${out}`);
  }
});
