import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import minifier from '../dist/minifier.cjs';
import { minifyCode } from '../packages/minifier/dist/index.mjs';

// Every fold of a constant condition is compared with the program before it, by running both.

const define = { 'process.env.NODE_ENV': '"production"', DEBUG: 'false', PROD: 'true' };

// A small deterministic generator (mulberry32), so that a failure can be repeated from its seed.
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T,>(items: readonly T[]): T => items[below(items.length)] };
}

function program(seed: number): string {
  const { below, pick } = random(seed);
  let ids = 0;
  const call = () => `t(${++ids})`;
  const text = () => pick(['process.env.NODE_ENV', '"production"', "'production'", '"test"', "''", 'v', 'DEBUG', 'PROD', 'true', 'false']);
  const equality = () => `${text()} ${pick(['===', '!==', '==', '!='])} ${text()}`;
  const condition = (depth: number): string => {
    switch (below(depth > 0 ? 9 : 5)) {
      case 0: case 1: case 2: return equality();
      case 3: return pick(['DEBUG', 'PROD', '!DEBUG', '!PROD', 'true', 'false', '!""', '!process.env.NODE_ENV']);
      case 4: return `${call()} === ${text()}`;
      case 5: return `${condition(depth - 1)} && ${condition(depth - 1)}`;
      case 6: return `${condition(depth - 1)} || ${condition(depth - 1)}`;
      case 7: return `!(${condition(depth - 1)})`;
      default: return `(${condition(depth - 1)})`;
    }
  };
  const value = (depth: number): string => {
    if (depth <= 0) return pick([call(), 'v', '"s"', 'o.f()', '[1, 2].length', '{}.x']).replace('{}.x', '({}).x');
    switch (below(9)) {
      case 0: case 1: case 2: return `${condition(1)} ? ${value(depth - 1)} : ${value(depth - 1)}`;
      case 3: return `[${value(depth - 1)}, ${value(depth - 1)}].join()`;
      case 4: return `\`a\${${value(depth - 1)}}b\``;
      case 5: return `(${condition(1)} ? o.f : g)()`;
      case 6: return `((x) => ${pick(['x + 1', '(x ? 1 : 2)', `${equality()} ? x : ${call()}`])})(${value(depth - 1)})`;
      // The comparison is only a part of what stands there.
      case 7: return pick([`typeof ${equality()}`, `"x" + ${equality()}`, `v === ${equality()}`, `${equality()} + "x"`, `${equality()}.length`, `-${equality()}`]);
      default: return `(${value(depth - 1)})`;
    }
  };
  const end = () => pick([';', ';', '\n']);
  const block = (depth: number): string => `{ ${statements(depth)} }`;
  function statement(depth: number): string {
    switch (below(depth > 0 ? 14 : 4)) {
      case 0: return call() + end();
      case 1: return `log.push(${value(1)})${end()}`;
      case 2: return `v = ${value(2)}${end()}`;
      case 3: return pick(['"use strict";', '(v)\n', '[v].length\n', '`x`\n', '/v/.test("v")\n', '+v\n']);
      case 4: case 5: return `if (${condition(1)}) ${block(depth - 1)}\n`;
      case 6: case 7: return `if (${condition(1)}) ${block(depth - 1)} else ${block(depth - 1)}\n`;
      case 8: return `if (${condition(1)}) ${block(depth - 1)} else if (${condition(1)}) ${block(depth - 1)} else if (${condition(0)}) ${block(depth - 1)}\n`;
      case 9: return `if (${condition(1)}) ${pick([call(), `v = ${value(1)}`])}; else ${call()};\n`;
      case 10: {
        const declaration = `{ ${pick(['var h = 1;', 'function h() {}', 'let h = 2; t(h);', 'const h = 3; t(h);'])} }`;
        const other = block(0);
        return `if (${condition(0)}) ${pick([declaration, `${declaration} else ${other}`, `${other} else ${declaration}`])}\n`;
      }
      case 11: return `for (let i = 0; i < 2; i++) ${pick(['', `if (${condition(0)}) `])}${block(depth - 1)}\n`;
      case 12: return `switch (${call()}) { case ${ids}: ${value(1)}; default: ${condition(0)} ? ${pick(['{}.x', '{ a: 1 }', call()])} : ${call()}; }\n`;
      default: return `log.push((function () { ${statements(depth - 1)} return ${pick(['', '\n'])}${value(1)} })())${end()}`;
    }
  }
  function statements(depth: number): string {
    return Array.from({ length: 1 + below(4) }, () => statement(depth)).join(' ');
  }
  // Whether `h` is declared shows in the kind of the error.
  return `${statements(3)}\nlog.push(typeof h, h);`;
}

function run(code: string): string {
  const log: unknown[] = [];
  const context = vm.createContext({
    log, v: 'production', DEBUG: false, PROD: true, process: { env: { NODE_ENV: 'production' } },
    t: (id: unknown) => { log.push(['t', id]); return id; },
  });
  let end = 'done';
  try {
    vm.runInContext('var o = { f() { return this === o ? "o" : "none"; } }, g = function () { return "g"; };\n', context);
    vm.runInContext(code, context, { timeout: 1000 });
  } catch (error) {
    // The two programs name things differently, so only the kind of the error counts.
    end = (error as Error).name;
  }
  return JSON.stringify([log, end]);
}

// pulsec-bundle without --minify: whitespace, and only the conditions that a define decides.
const bundled = (source: string) => minifier.minifyJs(source, minifier.FLAG.WHITESPACE | 64, Object.keys(define), Object.values(define));

const settings: Record<string, (source: string) => string> = {
  minified: source => minifyCode(source, { define }),
  'names kept': source => minifyCode(source, { define, identifiers: false }),
  'as pulsec-bundle runs it without --minify': bundled,
  'syntax kept': source => minifyCode(source, { define, syntax: false }),
  'without a define': source => minifyCode(source),
};

test('folded conditions behave like the program they come from', () => {
  let compared = 0, folded = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const source = program(seed);
    try { new vm.Script(source); } catch { continue; }
    const expected = run(source);
    if (expected.endsWith('"SyntaxError"]')) continue;
    for (const [name, write] of Object.entries(settings)) {
      const code = write(source);
      assert.equal(run(code), expected, `seed ${seed}, ${name}\n--- source\n${source}\n--- output\n${code}`);
      if (write === bundled && code.length < minifyCode(source, { define, identifiers: false, syntax: false }).length) folded++;
    }
    compared++;
  }
  assert.ok(compared > 1000, `only ${compared} programs ran`);
  assert.ok(folded > 800, `only ${folded} programs were folded`);
});

test('nested and repeated constant conditions take linear time', () => {
  const count = 20000;
  const shapes = {
    sequence: 'if (false) { a() }'.repeat(count),
    nested: 'if (true) {'.repeat(count) + 'a()' + '}'.repeat(count),
    conditionals: 'x = ' + '(true ? '.repeat(count) + 'a' + ' : b)'.repeat(count),
    chain: 'if (false) { a() } else '.repeat(count) + '{ b() }',
  };
  for (const [name, source] of Object.entries(shapes)) {
    const started = performance.now();
    minifyCode(source);
    // Quadratic work took seconds on these; linear work takes milliseconds, so the bound can be generous.
    assert.ok(performance.now() - started < 2000, name);
  }
});
