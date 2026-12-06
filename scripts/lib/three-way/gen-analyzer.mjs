/**
 * Analyzer inputs for the three-way comparison, ported from the analyzer attack harness used in review rounds
 * 3-6 (scratchpad advc/attack*.mjs and fuzz.mjs). Each generator returns module sources; `DEP` stands for a
 * module specifier whose loading the oracle observes. The oracle (Node) counts calls to the instrumented
 * globals f, g, tag, register, Foo, x0.m and the `sink` setter (see runner-child.mjs).
 */
import { createRng } from '../../verify-differential.mjs';

export function attack1() {
  // 1. Type-angle matching on JavaScript comparisons.
  const lefts = ['x0', 'x0.m', 'x0[0]', '(x0)', 'sink++', 'sink--', '1', '"s"', 'x0?.m', 'typeof x0', 'void 0', 'this', 'null'];
  const mids = ['x0', 'T', 'import(DEP)', 'x0.m', 'T, U', '-1', '(f())', '[T]', '{}', 'x0 ? T : U', 'T | U', 'T & U', 'typeof T', 'T extends U ? T : U', 'T[]', 'keyof T'];
  const afters = [
    '/[/*]/', '/[/*]/.test(f())', '(f())', '`${f()}`', '[f()]', 'f()', '-f()', '+f()', '!f()', '~f()', '\nf()', '\n(f())', '\n/[/*]/.test(f())',
    '{}', '[]', '-1', '(0)', '0', 'x0 ? f() : 0', 'import(DEP)', '=== 0', '>= 0', '> 0', '>> 0',
  ];
  const wraps = [
    (e) => `export const a = ${e}; export const b = f();`,
    (e) => `export const a = ${e}, b = f();`,
    (e) => `export default ${e}; export const b = f();`,
    (e) => `export const a = () => ${e}; export const b = f();`,
    (e) => `export const a = [${e}]; export const b = f();`,
    (e) => `function q() { ${e} } export const b = f();`,
    (e) => `export function q() { ${e} } export const b = f();`,
    (e) => `class Q { m() { ${e} } } export const b = f();`,
    (e) => `export const o = { m() { return ${e}; } }; export const b = f();`,
    (e) => `${e}; export const b = f();`,
    (e) => `if (x0) ${e}; export const b = f();`,
    (e) => `export const a = ${e}`,
    (e) => `export const a = {k: ${e}}`,
  ];
  const list = [];
  for (const l of lefts) for (const m of mids) for (const a of afters) {
    const e = `${l} < ${m} > ${a}`;
    for (const w of wraps) list.push(w(e));
  }
  // Additional dense shapes without spaces.
  for (const l of ['x0', 'sink++', 'sink--', 'x0.m']) for (const a of ['/[/*]/', '(f())', '`${f()}`']) {
    list.push(`export const a=${l}<x0>${a}; export const b=f();`);
    list.push(`export const a=${l}<import(DEP)>${a};`);
    list.push(`function q(){${l}<x0>${a}} export const b=f();`);
  }
  return list;
}

export function attack2() {
  // 2. Operand ends followed by a line break (ASI) and 3. keyword-like property names.
  const WORDS = [
    'function', 'class', 'async', 'get', 'set', 'static', 'new', 'delete', 'typeof', 'void', 'await', 'yield',
    'enum', 'interface', 'type', 'abstract', 'declare', 'namespace', 'module', 'of', 'in', 'as', 'satisfies',
    'let', 'import', 'export', 'default', 'return', 'this', 'super', 'null', 'true', 'var', 'const', 'if',
    'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
    'with', 'instanceof', 'debugger', 'extends', 'implements', 'require', 'exports', 'from', 'target', 'meta',
    'accessor', 'readonly', 'private', 'public', 'protected', 'override', 'is', 'keyof', 'infer', 'unique',
    'asserts', 'out', 'constructor', 'package', 'arguments', 'eval', 'undefined', 'NaN',
  ];
  const operands = [];
  for (const w of WORDS) {
    operands.push(`x0.${w}`, `x0?.${w}`, `x0 . ${w}`, `x0\n.${w}`, `x0./*c*/${w}`, `({${w}: 1}).${w}`, `x0.${w}.${w}`);
  }
  operands.push(
    'this', 'null', 'true', 'false', 'sink++', 'sink--', 'x0', '1', '1.', '.5', '1e+5', '1_000', '5n', '0x1F', '"s"', "'s'", '`t`', '`${1}`',
    '/re/', '/re/g', '/[/]/', 'x0[0]', 'x0?.[0]', 'x0.m``', '(1)', '[1]', '({})', 'import.meta', 'import.meta.url', 'new Foo', 'new Foo()',
    'typeof x0', 'void 0', 'x0 in x0', 'x0 instanceof Foo', 'async', 'of', 'let', 'yield_', '$', '_', '\\u0061sync', 'ä',
    'function () {}', 'class {}', '() => {}', 'async () => {}', 'x => x', '(x0)', '!x0', '-x0',
  );
  const nexts = ['f()', '(f)()', '[f()]', '`${f()}`', '/[/*]/.test(f())', '+f()', '-f()', '!f()', '~f()', '++sink', '--sink', 'import(DEP)', 'sink = 1', 'new Foo()', 'x0.m()', 'export const z = f();', 'var u = f();', ';f()'];
  const seps = ['\n', ' //c\n', ' /*\n*/ ', ' ', '\r\n'];
  const heads = [
    (o) => `export default () => ${o}`,
    (o) => `export const a = () => ${o}`,
    (o) => `export const a = ${o}`,
    (o) => `export let a = 1, b = ${o}`,
    (o) => `export default ${o}`,
    (o) => `const a = ${o}`,
    (o) => `export const a = [() => ${o}`,
    (o) => `export const a = {k: () => ${o}}`,
    (o) => `export const a = x0 ? () => ${o} : 0`,
  ];
  const list = [];
  for (const h of heads) for (const o of operands) for (const s of seps) for (const n of nexts) {
    let src = h(o) + s + n;
    if (h(o).includes('[() =>')) src = h(o) + s + ', ' + n + ']';
    if (h(o).includes('{k: () =>')) src = h(o) + '}' + s + n;
    list.push(src);
  }
  // 3. Keys in object literals with an open conditional.
  for (const w of WORDS) {
    for (const t of [
      `export const o = x0 ? {${w}: f()} : {};`, `export const o = x0 ? {} : {${w}: f()};`, `export const o = x0 ? {${w} /*c*/ : f()} : 0;`,
      `export const o = x0 ? {${w}\n: f()} : 0;`, `export const o = x0 ? {a: 1, ${w}: f()} : 0;`, `export const o = x0 ? [{${w}: f()}] : 0;`,
      `export const o = x0 ? ({${w}: f()}) : 0, p = 1;`, `export const o = x0 ? {${w}() { g(); }, k: f()} : 0;`,
      `export const o = x0 ? {get ${w}() { g(); }, k: f()} : 0;`, `export const o = x0 ? {async ${w}() { g(); }, k: f()} : 0;`,
      `export const o = x0 ? {*${w}() { g(); }, k: f()} : 0;`, `export const o = x0 ? {static: 1, ${w}: f()} : 0;`,
      `export const o = x0 ? x0.${w} : f();`, `export const o = x0 ? x0?.${w} : f();`, `export const o = x0?.${w} ? f() : 0;`,
      `export const o = {${w}: x0 ? f() : 0};`, `export const o = {${w}: x0 ? 0 : f()}, p = {${w}: 1};`,
      `export const o = x0 ? {${w}: 1}.${w} + f() : 0;`, `export default x0 ? {${w}: f()} : {};`,
      `export const o = x0 ? { [${JSON.stringify(w)}]: f() } : 0;`, `export const o = {${w}}`, `export const o = x0 ? {${w}} : f();`,
    ]) list.push(t);
  }
  return list;
}

export function attack3() {
  // 6. Binding patterns: computed keys and defaults, nested, for heads, plain and exported.
  const keys = ['f()', '(await import(DEP)).key', 'x0.m()', '`${f()}`', 'tag`k`', 'new Foo()', 'sink = 1', '"k"', '0', 'x0 < x0 > (f())',
    '/]/.test("]") ? f() : 0', '/[/*]/.test("") ? 0 : f()', '(f(), "a")', 'import(DEP) && "k"', '"}" + f()', '[f()]', '{a: f()}.a', 'x0?.m?.()'];
  const defaults = ['f()', 'import(DEP)', '(sink = 1)', 'sink = 1', 'sink += 1', 'sink++', 'new Foo', 'class { static s = f() }', 'function () {}()',
    '(() => f())()', 'tag``', 'x0.m``', '(0, f)()', 'f\n()', '[...x0]', '{...x0}', '{ [f()]: 1 }', 'x0 ? f() : 0', 'x0 < 1', '"}" + f()',
    '/}/.test(f())', '`${f()}`', 'await f()', 'delete x0.zz', 'x0 = 1', '() => { g(); }', 'function () { g(); }', '(b = f()) => b', 'class { m() { g(); } }',
    '{ k: 1 }', '[1, 2]', '1', '"s"', 'x0.m', '() => sink = 1', '{ a: 1 }.a', 'y => ({ k: y })', 'async () => await f()'];
  const shapes = [
    (k, d) => `{ [${k}]: a }`, (k, d) => `{ a = ${d} }`, (k, d) => `{ b: { [${k}]: a } = {} }`, (k, d) => `[{ [${k}]: a } = {}]`,
    (k, d) => `[[a = ${d}] = []]`, (k, d) => `{ b: [a = ${d}] = [] }`, (k, d) => `{ [${k}]: a = ${d} }`, (k, d) => `{ z, a = ${d}, ...r }`,
    (k, d) => `[a, , c = ${d}, ...r]`, (k, d) => `{ a: { b = ${d} } = {} }`, (k, d) => `{ a = ${d}, z = 1 }`,
  ];
  const wraps = [
    (p) => `export const ${p} = {};`, (p) => `export let ${p} = {}, w = 1;`, (p) => `export var q = 1, ${p} = {};`,
    (p) => `const ${p} = {}; export const w = 1;`, (p) => `let ${p} = {}\nexport const w = 1;`, (p) => `var ${p} = {}, w = 2; export { w };`,
    (p) => `for (const ${p} of [{}]) {} export const w = 1;`, (p) => `for (let ${p} = {}; false;) {} export const w = 1;`,
    (p) => `for (var ${p} in { k: 1 }) {} export const w = 1;`, (p) => `export const fn = (${p} = {}) => 0;`, (p) => `export function fn(${p} = {}) {}`,
  ];
  const list = [];
  for (const s of shapes) for (const k of keys) for (const d of defaults) {
    if (!s.toString().includes('${k}') && k !== keys[0]) continue;
    if (!s.toString().includes('${d}') && d !== defaults[0]) continue;
    const p = s(k, d);
    for (const w of wraps) {
      const src = w(p);
      list.push(src);
      // Arrays need an array value.
      if (p.startsWith('[')) list.push(src.replace('= {}', '= []').replace('of [{}]', 'of [[]]'));
    }
  }
  // Export names: nothing inside keys or defaults is exported.
  list.push(
    'export const { a = { b: x0 }, c } = {};', 'export const [a = [x0]] = [1];', 'export const { a = ({ b }) => b, c } = {};',
    'export const { a: { b }, c = { d: 1 } } = { a: {} };', 'export const { [`${"k"}`]: a, b = function c() {} } = {};',
    'export const { a = class B {} } = {};', 'export const { a, b: [c, { d: e = 1 }] = [1, {}] } = {};',
    'export const { a = (b, c) => [b, c], d = (e = 1) => e } = {};', 'export const [{ a } = { a: 1 }, [b] = [2]] = [];',
  );
  return list;
}

export function attack5() {
  // Statement-level heuristics: contextual words as names, expression statements, directive strings,
  // braces that close object literals, arrow blocks and postfix updates before a line break.
  const names = ['type', 'declare', 'async', 'abstract', 'namespace', 'module', 'interface', 'enum_', 'of', 'as', 'satisfies', 'from', 'get', 'set', 'static', 'let', 'readonly', 'global', 'accessor', 'is', 'out'];
  const uses = [
    (n) => `${n} = f();`, (n) => `${n}(1);`, (n) => `${n}\n(1);`, (n) => `${n}.x = f();`, (n) => `${n}\nf();`, (n) => `${n}\n[0] = f();`,
    (n) => `${n}\n/[/*]/.test(f());`, (n) => `${n} / 2\nf();`, (n) => `${n}\n\`\${f()}\`;`, (n) => `${n} ? f() : 0;`, (n) => `${n}, f();`,
    (n) => `${n} = {m() { g(); }} / x0\nexport const z = f();`, (n) => `${n}\n${n} / 2; export const z = f();`, (n) => `${n}++; export const z = 1;`,
    (n) => `${n} += f();`, (n) => `${n}\nimport(DEP);`, (n) => `${n}\nfunction h() {}\nf();`, (n) => `${n} in x0 && f();`, (n) => `${n} instanceof Object || f();`,
  ];
  const list = [];
  for (const n of names) for (const u of uses) list.push(`var ${n} = f; ${u(n)}`.replace('var let', 'var let_'));
  // Expression statements and what ends them.
  const starts = ['"s"', "'s'", '`t`', '/re/', '1', '.5', '1..toString()', '[x0]', '(x0)', '!x0', '-x0', '+x0', '~x0', 'x0', 'x0.m', 'import.meta', 'this', 'null', 'new Foo',
    'x0?.m', '{}', 'void 0', 'typeof x0', '"use strict"', '"s"\n', 'class {}', 'function () {}', '() => {}', 'x => x', 'async () => {}', 'sink++', 'sink--'];
  const conts = ['.length', '.concat(f())', ' + f()', ', f()', ' && f()', '\nf()', '\n(f)()', '\n[f()]', '\n`${f()}`', '\n/[/*]/.test(f())', '; f()', ' /*\n*/ f()',
    '\n+f()', '\n-f()', '\n!f()', ' / /[/*]/.test(f())', ' / 2 / f()', '\nexport const z = f();', '; export const z = f();', '\nimport(DEP)', ' ? f() : 0', '\n? f() : 0'];
  for (const s of starts) for (const c of conts) {
    list.push(`${s}${c}; export const w = 1;`);
    list.push(`export const w = 1;\n${s}${c}`);
    list.push(`if (x0) { ${s}${c} } export const w = 1;`);
  }
  // Object literal / block braces followed by `/`.
  for (const b of ['{}', '{a: 1}', '{m() {}}', 'class {}', 'function () {}', '() => {}', 'class { m() {} }', '{a: {b: 1}}']) {
    for (const after of [' / 2 / f()', '\n/ /[/*]/.test(f())\nexport const z = f();', ' /*c*/ / 1 / f()', '\n/[/*]/.test(f())']) {
      list.push(`export const a = ${b}${after};`);
      list.push(`export const a = [${b}${after}];`);
      list.push(`export default ${b}${after};`);
      list.push(`x0.k = ${b}${after};`);
      list.push(`export const a = x0 ? ${b} : ${b}${after};`);
      list.push(`export const a = () => { return ${b}${after}; }; export const z = f();`);
      list.push(`export class C { x = ${b}${after} } export const z = f();`);
      list.push(`export const a = (p = ${b}${after}) => p; export const z = f();`);
      list.push(`{ }\n/[/*]/.test(f()); export const z = 1;`);
      list.push(`if (x0) {}\n/[/*]/.test(f()); export const z = 1;`);
      list.push(`label: {}\n/[/*]/.test(f()); export const z = 1;`);
    }
  }
  return list;
}

export function attack6() {
  // 6. Type-list shapes read as JavaScript: type keywords before `(`, template literals, `-`/`+`
  // before `readonly`/`?`, defaults inside inner type parameter lists, `<<`, property-key keywords.
  const pre = ['var keyof = f, infer = f, readonly = 1, is = f, as = f, asserts = f, unique = f, out = f;'];
  const lefts = ['x0', 'x0.m', 'sink++', '(x0)'];
  const mids = [
    'extends (f())', 'keyof (f())', 'keyof (1)', 'infer (1)', 'is (1)', 'as (1)', 'asserts (1)', 'unique (1)', 'out (1)', 'typeof (f())',
    'x0 < x0 > (f())', 'x0 < x0 > (sink = 1)', '(x0, sink = 1)', '[sink = 1]', '{k: sink = 1}', '`${x0}`', '`${f()}`', '`${x0.m}`',
    '-readonly', '- readonly', '-x0', '+x0', '+ readonly', '-?x0 : 1', 'x0, x0 = 1', '(x0) => x0', 'x0 < x0 = 1 > (0)',
    '{delete: 1}', '{new: 1}', 'delete x0.zz', '{await: 1}', 'x0 < x0, E = f() > (x0) => x0',
  ];
  const afters = ['(f())', '(0)', '0', '`${f()}`', '[f()]', '\nf()', '-f()', '{}', '(x0) => x0'];
  const wraps = [
    (e) => `${pre} export const a = ${e}; export const b = f();`,
    (e) => `${pre} export const a = ${e}, b = f();`,
    (e) => `${pre} export const a = ${e}, b = 1;`,
    (e) => `${pre} export default ${e}; export const b = 1;`,
    (e) => `${pre} export const a = [${e}];`,
    (e) => `${pre} export const a = () => ${e}, b = 1;`,
  ];
  const list = [];
  for (const l of lefts) for (const m of mids) for (const a of afters) for (const w of wraps) list.push(w(`${l} < ${m} > ${a}`));
  for (const l of lefts) for (const a of afters) for (const w of wraps) {
    list.push(w(`${l} << x0 > ${a}`));
    list.push(w(`${l} << x0, x0 = f() > ${a}`));
    list.push(w(`${l} << x0, E = 1 > (x0) => x0`));
  }
  return list;
}

export function attack7() {
  // 7. Round 4: function after return/yield and a line break, regex after control heads and blocks
  // inside pattern defaults, `>` followed by `()`.
  const seps = [' ', '\n', ' /*c*/ ', ' //c\n', ' /*\n*/ '];
  const fns = ['function h(){}', 'function* h(){}', 'async function h(){}', 'function(){}', 'class H{}'];
  const tails = ['/[/*]/.test(1)', '/}/g', '/2/1', '/[/*]/', '(f())', '\n/[/*]/.test(f())'];
  const list = [];
  for (const sep of seps) for (const fn of fns) for (const t of tails) {
    list.push(`export function q(){return${sep}${fn} ${t}} export const z=f();`);
    list.push(`export function* q(){yield${sep}${fn} ${t}} export const z=f();`);
    list.push(`export const q=()=>{return${sep}${fn} ${t}}, z=f();`);
  }
  const stmts = ['x0;', 'x0; {}', 'x0\n{}', 'if(1)', 'if(x0)', 'while(0)', 'for(;0;)', 'for(const k of [])', 'for(const k in {})', 'x0.if(1)', 'g(1)', 'if(1){}', 'if(1){} else', 'do{}while(0);', '{}', ';', 'try{}finally{}', 'x0.while(0)', 'if(1) x0; else'];
  const bodies = ['/}/.test(0);', '/]/.test(0);', '/{/.test(0);', '/,b=f()/;', '/2/1;', '{ /}/; }'];
  for (const st of stmts) for (const b of bodies) {
    list.push(`export const {a=function(){${st} ${b}}, b}={};`);
    list.push(`export const {a=function(){${st} ${b}}, b=f()}={};`);
    list.push(`export const [a=function(){${st} ${b}}, b]=[];`);
    list.push(`export const {a=()=>{${st} ${b}}, b}={};`);
    list.push(`export const {a={m(){${st} ${b}}}, b}={};`);
  }
  for (const l of ['x0', 'x0.m', 'sink++']) for (const m of ['import(DEP).x', 'x0', 'keyof (1)']) for (const a of ['()', '( )', '(/*c*/)', '(1)', '(f())', '()\nf()']) {
    list.push(`var keyof = f; export const a = ${l} < ${m} > ${a}; export const b = 1;`);
    list.push(`var keyof = f; export const {a = ${l} < ${m} > ${a}, b} = {};`);
  }
  return list;
}

export function attack8() {
  // 8. Round 5: brackets, quotes and slashes inside strings, templates, regexes and comments of
  // control heads and function parameters, in pattern defaults, function bodies and the top level.
  const lits = ['")"', "'('", '"{"', "'}'", '`)`', '`(${")"}`', '/\\)/', '/[(]/', '/\\//', '"/"', '"\\")"', '`/*`', '"*/"'];
  const cmts = ['/*)*/', '/*(*/', '/*}*/', '/*/*/', '//)\n', '//(\n'];
  const heads = [];
  for (const l of lits) heads.push(`if(${l})`, `while(${l}&&0)`, `for(;${l}&&0;)`, `if(x0.m(${l}))`, `for(const k of [${l}])`);
  for (const c of cmts) heads.push(`if(${c}1)`, `if(1${c})`, `while(${c}0)`);
  const tails = ['/;/.test(0);', '/}/.test(0);', '/]/.test(0);', '/,b=f()/;', '{} /}/.test(0);', '/2/1;'];
  const wraps = [
    (h, t) => `export const {a=function(){${h} ${t}}, b}={};\nexport const z=f();`,
    (h, t) => `export const [a=()=>{${h} ${t}}, b=f()]=[];`,
    (h, t) => `function q(){${h} ${t}} export const b = f();`,
    (h, t) => `export const o = { m(){${h} ${t}} }, b = f();`,
    (h, t) => `${h} ${t} export const b = f();`,
    (h, t) => `export const a = () => { ${h} ${t} }, b = 1;`,
  ];
  const list = [];
  for (const h of heads) for (const t of tails) for (const w of wraps) list.push(w(h, t));
  const params = [];
  for (const l of lits) params.push(`(a=${l})`, `(a=x0.m(${l}))`);
  for (const c of cmts) params.push(`(${c}a)`, `(a${c})`);
  for (const p of params) {
    list.push(`export const {a=function${p}{} /1/1, b}={};`);
    list.push(`export const a=function${p}{} /1/1, b=f();`);
    list.push(`function q(){return function h${p}{} /1/1} export const b = f();`);
    list.push(`function q(){return\nfunction h${p}{} /}/.test(0)} export const b = f();`);
    list.push(`function q(){x0;function h${p}{} /}/.test(0)} export const b = f();`);
    list.push(`export const {a=function(){function h${p}{} /}/.test(0);}, b=f()}={};`);
    list.push(`export const {a=function(){return function h${p}{} /1/1;}, b=f()}={};`);
  }
  return list;
}

export function attack9() {
  // 9. Comments and line breaks between a control head's `)` or a block's `}` and a regex.
  const gaps = [' ', '\n', ' /*c*/ ', ' //c\n', ' /*\n*/ ', ' /*)*/ ', ' //)\n', '\n//(\n'];
  const list = [];
  for (const g of gaps) for (const h of ['if(1)', 'if(")")', 'while(0)', 'for(;0;)', 'if(1){}', 'if(")"){}', 'function h(){}', 'function h(a=")"){}', 'x0;{}']) {
    for (const t of ['/;/.test(0);', '/}/.test(0);', '/,b=f()/;']) {
      list.push(`function q(){${h}${g}${t}} export const b = f();`);
      list.push(`export const {a=function(){${h}${g}${t}}, b}={};\nexport const z=f();`);
      list.push(`${h}${g}${t} export const b = f();`);
    }
  }
  for (const g of gaps) for (const p of ['()', '(a=")")', '(a=/[(]/)']) {
    list.push(`function q(){return function h${p}{}${g}/1/1} export const b = f();`);
    list.push(`export const {a=function${p}{}${g}/1/1, b}={};`);
  }
  return list;
}

/** Random modules from a small grammar (advc/fuzz.mjs). */
export function grammarModules(seed, count) {
  const rand = createRng(seed);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const WORDS = ['of', 'type', 'async', 'get', 'set', 'static', 'delete', 'class', 'function', 'in', 'new', 'default', 'as', 'yield', 'let', 'module', 'exports', 'enum', 'declare'];
  const SEP = [' ', ' ', ' ', '\n', ' /*c*/ ', ' //c\n', ' /*\n*/ ', ' '];
  let depth = 0;
  function atom() {
    return pick([
      'x0', 'x0.m', `x0.${pick(WORDS)}`, `x0?.${pick(WORDS)}`, '1', '.5', '"s"', '"}"', "'/*'", '`t`', '`${x0}`', '/[/*]/', '/}/g', '/re/', 'this', 'null',
      'sink', 'y', '[]', '{}', '(x0)', `{${pick(WORDS)}: ${expr()}}`, `[${expr()}]`, `(${expr()})`, '() => {}', `() => ${expr()}`, 'function () { g(); }',
      'class { m() { g(); } }', `{ m() { return ${expr()}; } }`, 'f()', 'g()', 'import(DEP)', 'new Foo', 'x0.m()', 'tag`x`', 'sink++', 'typeof x0',
    ]);
  }
  function expr() {
    if (++depth > 3) { depth--; return pick(['x0', '1', 'y', '"s"']); }
    let e = atom();
    const n = Math.floor(rand() * 3);
    for (let i = 0; i < n; i++) {
      e += pick(SEP) + pick(['<', '>', '/', '+', '-', '*', '&&', '||', '??', ',', '<=', '>>', '===', 'instanceof', 'in']) + pick(SEP) + atom();
    }
    if (rand() < 0.15) e = `${e} ? ${atom()} : ${atom()}`;
    depth--;
    return e;
  }
  function statement(i) {
    return pick([
      () => `export const e${i} = ${expr()};`,
      () => `export let e${i} = ${expr()}, e${i}b = ${expr()};`,
      () => `export const { [${expr()}]: e${i} = ${expr()} } = {};`,
      () => `export const [e${i} = ${expr()}] = [];`,
      () => `const e${i} = ${expr()}`,
      () => `export default ${expr()};`,
      () => `export function e${i}() { return ${expr()}; }`,
      () => `if (x0) { ${expr()} }`,
      () => `${expr()};`,
      () => `export const e${i} = () => ${expr()}`,
      () => `export const e${i} = x0 ? ${expr()} : ${expr()}`,
    ])() + pick(['\n', '\n', ' ', '']);
  }
  const list = [];
  for (let k = 0; k < count; k++) {
    let src = '';
    let hasDefault = false;
    const n = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < n; i++) {
      const st = statement(i);
      if (st.startsWith('export default')) { if (hasDefault) continue; hasDefault = true; }
      src += st;
    }
    list.push(src);
  }
  return list;
}

export const ATTACKS = { attack1, attack2, attack3, attack5, attack6, attack7, attack8, attack9 };
