/**
 * Module-graph generator for the bundler three-way comparison.
 *
 * A case is { name, files, entry, features }. The entry sets `globalThis.__fz` to an object of named probes;
 * every module pushes `eval:<name>` to `globalThis.__obs.log` so the evaluation order is observed.
 *
 * Features (the input axes of bundler-configs.pict):
 *   entry         esm | cjs
 *   cjsEdge       none | static | require | uncalledRequire | dynamic   how the graph reaches c.cjs
 *   cjsStrict     sloppy | strict                                       "use strict" in the CommonJS modules
 *   evalForm      none | direct | paren | indirect                      eval(s) / (eval)(s) / (0,eval)(s)
 *   genNames      off | on     user bindings spelled like generated helpers (also hiding import())
 *   braceAfterOp  off | on     object literals right after an operator or expression keyword
 *   topThisArgs   off | on     top-level `this` / `arguments` probes (and the round-5 `arguments` forms)
 *   unusedImport  off | on     an unused named import of a CommonJS module whose exports throw from ownKeys
 *   legacy        off | on     the original differential generator's graph (cycles, TLA, barrels)
 *   cjsProxy      off | default | named | unused | namespace | namespaceUnused | require | reexport | bare | lazyNamed
 *                 how px.cjs, whose module.exports is a Proxy recording its traps and a getter, is imported;
 *                 judged by trap-contract.mjs (the case carries `trapContract`)
 * The shapes are taken from the round-6 scratch fuzzer (fuzz-r6b.mjs) and the Sol round-1 findings.
 */
import { createRng, generateBundlerCase as generateLegacyCase } from '../../verify-differential.mts';

export const FEATURE_VALUES = Object.freeze({
  entry: ['esm', 'cjs'],
  cjsEdge: ['none', 'static', 'require', 'uncalledRequire', 'dynamic'],
  cjsStrict: ['sloppy', 'strict'],
  evalForm: ['none', 'direct', 'paren', 'indirect'],
  genNames: ['off', 'on'],
  braceAfterOp: ['off', 'on'],
  topThisArgs: ['off', 'on'],
  unusedImport: ['off', 'on'],
  legacy: ['off', 'on'],
  exportStarAs: ['off', 'on'],
  noSemi: ['off', 'on'],
  varRedecl: ['off', 'on'],
  cjsProxy: ['off', 'default', 'named', 'unused', 'namespace', 'namespaceUnused', 'require', 'reexport', 'bare', 'lazyNamed'],
});

export const CONFIG_VALUES = Object.freeze({
  format: ['esm', 'cjs', 'iife'],
  splitting: ['off', 'on'],
  treeshake: ['on', 'off'],
  minify: ['off', 'on'],
  runMode: ['host', 'empty'],
});

/**
 * Probe keys whose expected value differs by output format for documented reasons, removed from both the
 * oracle and the observation for that format.
 *   esm: CommonJS code inside an ES module file cannot stay sloppy.
 *   cjs: ES module code inside a CommonJS file sees the CommonJS wrapper's `arguments` (Node's own wrapper too).
 */
export const FORMAT_LIMITS = Object.freeze({
  esm: ['cjsSloppy'],
  cjs: ['args', 'dArgs', 'lArgs', 'evArgs'],
  iife: [],
});

const LOG = (tag) => `globalThis.__obs.log.push(${JSON.stringify(tag)});`;

// ES module top-level `this` (arrow included) and `arguments` probes.
const THIS_PROBE = '[this === undefined, (() => this)() === undefined]';
const ARGS_PROBE = '[typeof arguments, (() => typeof arguments)(), (function () { return typeof arguments; })()]';
// Round-5 shapes: `arguments` that is not a reference, or sits in a parameter list or a conditional.
const tryv = (e) => `(() => { try { return ${e}; } catch (e) { return e.constructor.name; } })()`;
const ARGS_FORMS = [
  'new (class { #arguments = 7; r() { return this.#arguments; } })().r()',
  'new (class { arguments = 17; static arguments = 3; })().arguments',
  '(class { static arguments() { return 4; } }).arguments()',
  '({ f(a = arguments[1]) { return a; } }).f(undefined, 8)',
  '(function (a = arguments.length) { return a; })(undefined, 1, 2)',
  '(class { static m(a = typeof arguments) { return a; } }).m()',
  '({ get g() { return arguments.length; } }).g',
  '({ get arguments() { return 2; } }).arguments',
  'true ? typeof arguments : "unused"',
  '({ k: 1 ? typeof arguments : 2 }).k',
  '({ arguments: 4 }).arguments',
  '`${typeof arguments}`',
  '((a = typeof arguments) => a)()',
  tryv('arguments.length'),
  tryv('typeof arguments.length'),
  '(async () => typeof arguments)()',
  '(function* () { yield arguments.length; })(1, 2).next().value',
  'Object.keys({ arguments() {} })',
  '((o) => o?.arguments)({ arguments: 6 })',
];
// Names the bundle generates for helpers.
const HELPER_NAMES = ['__import_m0', '__import_m1', '__import_m2', '__import_m3', '__load_m1', '__load_m2', '__get_ns_m1', '__get_ns_m2',
  '__lazy_ns_m2', '__ns_m0_0', '__ns_m3_0', '__ns_m4_1', '__esmA', '__esmV', '__require_m0', '__require_m1', '__require_m2',
  '__get_ns_m0', '__lazy_ns_m1', '__ns_ext_m0', '__ns_ext_m1', '__ns_m1_0', '__ns_m1_1', '__ns_m2_0', '__toESM', '__commonJS', '__export'];
// In CommonJS code a binding named like a require() helper fails the build (tested on its own elsewhere).
const CJS_HELPER_NAMES = ['__import_m0', '__import_m1', '__import_m2', '__load_m1', '__load_m2', '__esmA', '__esmV'];

export const EVAL_FORMS = Object.freeze({
  direct: (s) => `eval(${s})`,
  paren: (s) => `(eval)(${s})`,
  indirect: (s) => `(0, eval)(${s})`,
});

export function generateBundlerCase3(seed, features) {
  const rng = createRng(seed);
  const pick = (a) => a[Math.floor(rng() * a.length)];
  const chance = (p) => rng() < p;
  const f = { ...defaultFeatures(), ...features };
  const files = {};
  const outs = [];
  const helperTop = () => (f.genNames === 'on' && chance(0.6) ? `const ${pick(HELPER_NAMES)} = "top";\n` : '');
  const hiddenImport = (spec, cjs) => {
    if (f.genNames !== 'on') return `import("${spec}")`;
    const names = cjs ? CJS_HELPER_NAMES : HELPER_NAMES;
    return pick([
      `import("${spec}")`,
      `((${pick(names)}) => import("${spec}"))(1)`,
      `(function () { const ${pick(names)} = 2; return import("${spec}"); })()`,
    ]);
  };
  const argsProbe = () => `[${Array.from({ length: 1 + Math.floor(rng() * 3) }, () => pick(ARGS_FORMS)).join(', ')}]`;
  const objAfterOp = (a, b) => pick([
    `0 || { ${a}: 1 }`, `1 && { ${a}: 2, ${b} }`, `typeof { ${a}: 3 }`, `"${a}" in { ${a}: 4 }`, `\`\${{ ${a}: 5 }.${a}}\``,
    `null ?? { ${b} }`, `1 ? { ${b} } : { ${a}: 0 }`, `!{ ${a}: 0 }`, `void { ${b} }`, `[0 | { ${a}: 6 }.${a}]`, `({ ${a}: 7 }) instanceof Object`,
    `(() => { return { ${a}: 8 }; })()`, `1 + { ${a}: 9 }.${a}`, `-{ ${a}: 10 }.${a}`, `(0, { ${b}, ${a}: 11 })`,
  ]);

  // d.mjs: eager ES module with live bindings.
  files['d.mjs'] = [
    LOG('eval:d'),
    `export let v = ${1 + Math.floor(rng() * 9)};`,
    'export function f() { return v + 1; }',
    'export const o = { k: v };',
    'export function bump() { v++; }',
    f.topThisArgs === 'on' ? `export const dThis = ${THIS_PROBE};\nexport const dArgs = [${ARGS_PROBE}, ${argsProbe()}];` : 'export const dThis = 0, dArgs = 0;',
    helperTop(),
  ].join('\n');

  const trapContract = addCjsProxy(files, f.cjsProxy);

  // l.mjs: loaded lazily with import().
  const lReadsNs = chance(0.5);
  files['l.mjs'] = [
    lReadsNs ? 'import * as d from "./d.mjs";' : 'import { v, f, o } from "./d.mjs";',
    LOG('eval:l'),
    `export const lv = ${lReadsNs ? '[d.v, d.f(), d.o.k]' : '[v, f(), o.k]'};`,
    f.topThisArgs === 'on' ? `export const lThis = ${THIS_PROBE};\nexport const lArgs = ${argsProbe()};` : 'export const lThis = 0, lArgs = 0;',
    f.braceAfterOp === 'on' && !lReadsNs
      ? `export const ob = [${Array.from({ length: 1 + Math.floor(rng() * 3) }, () => objAfterOp(pick(['v', 'f', 'o']), pick(['v', 'o']))).join(', ')}];`
      : 'export const ob = 0;',
    helperTop(),
  ].join('\n');

  // c.cjs: CommonJS. `exports.x =` forms so Node's cjs-module-lexer finds the names.
  const useStrict = f.cjsStrict === 'strict' ? '"use strict";\n' : '';
  files['c.cjs'] = [
    `${useStrict}${LOG('eval:c')}`,
    'exports.cx = 5;',
    'exports.kind = typeof arguments;',
    'exports.self = this === module.exports;',
    'exports.sloppy = (function () { return this === undefined ? "strict" : "sloppy"; })();',
    f.genNames === 'on' && chance(0.5) ? `var ${pick(CJS_HELPER_NAMES)} = "cjs";` : '',
  ].join('\n');

  const imports = [];
  const pre = [];
  let cjsExpr = null;
  let cjsSloppyExpr = null;
  const isEsmEntry = f.entry === 'esm';

  if (isEsmEntry) {
    imports.push(pick([
      'import { v, bump, dThis, dArgs } from "./d.mjs";',
      'import * as dn from "./d.mjs";\nconst { bump, dThis, dArgs } = dn;\nconst vget = () => dn.v;',
    ]));
    const vRead = imports[0].includes('dn') ? 'vget()' : 'v';
    if (f.cjsEdge === 'static') {
      imports.push(pick(['import cdef, { cx } from "./c.cjs";', 'import * as cn from "./c.cjs";\nconst cdef = cn.default, cx = cn.cx;']));
      cjsExpr = '[cx, cdef.kind, cdef.self]';
      cjsSloppyExpr = 'cdef.sloppy';
    } else if (f.cjsEdge === 'require' || f.cjsEdge === 'uncalledRequire') {
      files['r.cjs'] = f.cjsEdge === 'require'
        ? `${useStrict}${LOG('eval:r:start')}\nconst c = require("./c.cjs");\n${LOG('eval:r:end')}\nexports.rc = c.cx;`
        : `${useStrict}${LOG('eval:r')}\nexports.load = () => require("./c.cjs");`;
      files['b.mjs'] = `${LOG('eval:b')}\nexport const bb = 1;`;
      // The static import of c.cjs comes after a module that reaches c.cjs through require() (Sol #5).
      const viaMid = chance(0.4);
      if (viaMid) files['mid.mjs'] = `import "./c.cjs";\n${LOG('eval:mid')}`;
      imports.push('import rmod from "./r.cjs";');
      imports.push(viaMid ? 'import "./mid.mjs";' : 'import { cx } from "./c.cjs";');
      imports.push('import { bb } from "./b.mjs";');
      cjsExpr = f.cjsEdge === 'require' ? '[rmod.rc, bb]' : `[typeof rmod.load, bb${viaMid ? '' : ', cx'}]`;
    } else if (f.cjsEdge === 'dynamic') {
      cjsExpr = `await ${hiddenImport('./c.cjs')}.then((m) => [m.default.cx, m.default.kind, m.default.self])`;
      cjsSloppyExpr = 'await import("./c.cjs").then((m) => m.default.sloppy)';
    }
    if (f.unusedImport === 'on') {
      files['p.cjs'] = `${LOG('eval:p')}\nexports.x = 1;\nmodule.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });`;
      files['u.mjs'] = `${pick(['import { x } from "./p.cjs";', 'import { x as unusedX } from "./p.cjs";', 'import pd, { x } from "./p.cjs";\nexport const pt = typeof pd;'])}\n${LOG('eval:u')}\nexport const uu = 1;`;
      imports.push('import * as un from "./u.mjs";');
      outs.push('uu: un.uu', 'pt: un.pt');
    }
    if (trapContract) {
      imports.push('import { pxv as pxvIn } from "./d.mjs";');
      outs.push('pxv: await pxvIn');
    }
    if (f.exportStarAs === 'on') {
      files['ns_leaf.mjs'] = 'export const alpha = 10;\nexport function inc(x) { return x + 1; }\n';
      files['ns_barrel.mjs'] = 'export * as zns from "./ns_leaf.mjs";\n';
      imports.push('import { zns } from "./ns_barrel.mjs";');
      outs.push('zns: [zns.alpha, zns.inc(4)]');
    }
    if (f.noSemi === 'on') {
      files['nosemi.mjs'] = [
        'let ran = 0',
        'const bumpNoSemi = () => { ran += 3 }',
        'bumpNoSemi()',
        'export const noSemiVal = ran',
      ].join('\n') + '\n';
      imports.push('import { noSemiVal } from "./nosemi.mjs";');
      outs.push('noSemiVal');
    }
    if (f.varRedecl === 'on') {
      files['varredecl.mjs'] = [
        'var vr = 1;',
        'var vr = vr + 2;',
        'if (true) { var vr = vr + 4; }',
        '{ var vr = vr + 8; }',
        'export const vrOut = vr;',
      ].join('\n') + '\n';
      imports.push('import { vrOut } from "./varredecl.mjs";');
      outs.push('vrOut');
    }
    if (f.evalForm !== 'none') {
      const form = EVAL_FORMS[f.evalForm];
      files['ev.mjs'] = [
        'import { v as vv, f as ff } from "./d.mjs";',
        LOG('eval:ev'),
        'const local = 11;',
        `export const ev = [${form('"typeof vv"')}, ${form('"typeof local"')}, ${form('"typeof ff === \\"function\\" ? ff() : \\"none\\""')}];`,
        `export const evArgs = ${form('"typeof arguments"')};`,
      ].join('\n');
      imports.push('import { ev, evArgs } from "./ev.mjs";');
      outs.push('ev', 'evArgs');
    }
    if (f.legacy === 'on') {
      const legacy = generateLegacyCase(seed);
      for (const [rel, content] of Object.entries(legacy.files)) {
        if (rel === 'package.json') continue;
        // The legacy graph's ASI trap (`const x = 1\n(function () {...})()`) throws when the module loads, which
        // hides every other probe of the case: keep it in one case of three.
        files[rel] = seed % 3 === 0 ? content : content.replace(/^(const noSemi_\d+ = \d+)$/gm, '$1;');
      }
      imports.push('import { run as legacyRun } from "./src/entry.mjs";');
      outs.push('legacy: await legacyRun()');
    }
    pre.push(LOG('eval:entry'), helperTop(), `const before = ${vRead};`, 'bump();');
    outs.unshift('before', `v: ${vRead}`, 'dThis', 'dArgs');
    if (f.topThisArgs === 'on') outs.push(`this: ${THIS_PROBE}`, `args: [${ARGS_PROBE}, ${argsProbe()}]`);
    if (cjsExpr) outs.push(`cjs: ${cjsExpr}`);
    if (cjsSloppyExpr) outs.push(`cjsSloppy: ${cjsSloppyExpr}`);
    outs.push(`lazy: await ${hiddenImport('./l.mjs')}.then((m) => ({ lv: m.lv, lThis: m.lThis, ob: m.ob }))`);
    outs.push('lArgs: await import("./l.mjs").then((m) => m.lArgs)');
    const body = [
      ...imports,
      ...pre,
      `export { bump };\nexport { v as liveV } from "./d.mjs";\nexport const exported = 1;\nexport default "def";`,
      `export function readV() { return ${vRead}; }`,
      `globalThis.__fz = (async () => ({ ${outs.join(', ')} }))();`,
    ];
    files['entry.mjs'] = body.join('\n') + '\n';
    return { name: `bundler-${seed}`, seed, files, entry: 'entry.mjs', features: f, trapContract };
  }

  // CommonJS entry: require() the ES module first and log nothing before it (Node evaluates a required ES
  // module at the require() call; bundles evaluate it eagerly, a known open item).
  const lines = [
    `${useStrict}const d = require("./d.mjs");`,
    'const c = require("./c.cjs");',
    LOG('eval:entry'),
    helperTop().replace(/^const/, 'var'),
  ];
  outs.push('before: d.v', 'dThis: d.dThis', 'dArgs: d.dArgs', 'cjs: [c.cx, c.kind, c.self]', 'cjsSloppy: c.sloppy');
  if (f.cjsEdge === 'require' || f.cjsEdge === 'uncalledRequire') {
    files['r.cjs'] = f.cjsEdge === 'require'
      ? `${LOG('eval:r')}\nexports.rc = require("./c.cjs").cx;`
      : `${LOG('eval:r')}\nexports.load = () => require("./c.cjs");`;
    lines.push('const r = require("./r.cjs");');
    outs.push(f.cjsEdge === 'require' ? 'r: r.rc' : 'r: typeof r.load');
  } else if (f.cjsEdge === 'dynamic') {
    outs.push(`dyn: ${hiddenImport('./c.cjs', true)}.then((m) => m.default.cx)`);
  }
  if (f.unusedImport === 'on') {
    // Reached through a static import of d.mjs: a named import reached only through import() may enumerate the
    // CommonJS exports by contract (esm-semantics.test.mjs: one ownKeys call after a lazy named import).
    files['p.cjs'] = `${LOG('eval:p')}\nexports.x = 1;\nmodule.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });`;
    files['u.mjs'] = `import { x } from "./p.cjs";\n${LOG('eval:u')}\nexport const uu = 1;`;
    files['d.mjs'] = `import { uu } from "./u.mjs";\nexport { uu };\n${files['d.mjs']}`;
    outs.push('uu: d.uu');
  }
  if (trapContract) outs.push('pxv: d.pxv');
  if (f.evalForm !== 'none') {
    const form = EVAL_FORMS[f.evalForm];
    files['ev.mjs'] = [
      'import { v as vv } from "./d.mjs";',
      LOG('eval:ev'),
      'const local = 11;',
      `export const ev = [${form('"typeof vv"')}, ${form('"typeof local"')}];`,
    ].join('\n');
    outs.push('ev: import("./ev.mjs").then((m) => m.ev)');
  }
  outs.push(`lazy: ${hiddenImport('./l.mjs', true)}.then((m) => ({ lv: m.lv, lThis: m.lThis, ob: m.ob }))`);
  lines.push('d.bump();');
  outs.push('v: d.v');
  // Resolve every probe (some are promises) into one object.
  lines.push(`const probes = { ${outs.join(', ')} };`);
  lines.push('globalThis.__fz = Promise.all(Object.values(probes)).then((vals) => Object.fromEntries(Object.keys(probes).map((k, i) => [k, vals[i]])));');
  files['entry.cjs'] = lines.join('\n') + '\n';
  return { name: `bundler-${seed}`, seed, files, entry: 'entry.cjs', features: f, trapContract };
}

const PX_TRAP = (t, k) => `T(${JSON.stringify(t)}, ${k})`;

/**
 * px.cjs: module.exports is a Proxy that records ownKeys, getPrototypeOf, getOwnPropertyDescriptor, get, has,
 * set, defineProperty and deleteProperty, plus a getter `pg`. `exports.pa =` forms let cjs-module-lexer find the
 * names. d.mjs re-exports `pxv` (the values read through the import) from the importing module.
 */
function addCjsProxy(files, use) {
  if (!use || use === 'off') return null;
  files['px.cjs'] = [
    LOG('eval:px'),
    'exports.pa = 1; exports.pb = 2; exports.pg = 3;',
    'const T = (t, k) => { globalThis.__obs.traps.push({ m: "px", t, k: typeof k === "symbol" ? k.toString() : k, at: globalThis.__obs.log.length }); };',
    'const target = { pa: 1, pb: 2 };',
    `Object.defineProperty(target, "pg", { enumerable: true, configurable: true, get() { ${PX_TRAP('getter', '"pg"')}; return 3; } });`,
    'module.exports = new Proxy(target, {',
    `  ownKeys(t) { ${PX_TRAP('ownKeys', 'undefined')}; return Reflect.ownKeys(t); },`,
    `  getPrototypeOf(t) { ${PX_TRAP('getPrototypeOf', 'undefined')}; return Reflect.getPrototypeOf(t); },`,
    `  getOwnPropertyDescriptor(t, k) { ${PX_TRAP('gopd', 'k')}; return Reflect.getOwnPropertyDescriptor(t, k); },`,
    `  get(t, k, r) { ${PX_TRAP('get', 'k')}; return Reflect.get(t, k, r); },`,
    `  has(t, k) { ${PX_TRAP('has', 'k')}; return Reflect.has(t, k); },`,
    `  set(t, k, v, r) { ${PX_TRAP('set', 'k')}; return Reflect.set(t, k, v, r); },`,
    `  defineProperty(t, k, d) { ${PX_TRAP('defineProperty', 'k')}; return Reflect.defineProperty(t, k, d); },`,
    `  deleteProperty(t, k) { ${PX_TRAP('deleteProperty', 'k')}; return Reflect.deleteProperty(t, k); },`,
    '});',
  ].join('\n');
  let importer = 'eval:pxu';
  let from = './pxu.mjs';
  const body = {
    default: ['import pxd from "./px.cjs";', 'export const pxv = [pxd.pa, pxd.pg];'],
    named: ['import { pa, pg } from "./px.cjs";', 'export const pxv = [pa, pg];'],
    unused: ['import { pa } from "./px.cjs";', 'export const pxv = [];'],
    namespace: ['import * as pxn from "./px.cjs";', 'export const pxv = [pxn.pa, pxn.default.pb];'],
    namespaceUnused: ['import * as pxn from "./px.cjs";', 'export const pxv = [];'],
    require: ['import pxr from "./pxr.cjs";', 'export const pxv = pxr.v;'],
    reexport: ['export { pa, pg } from "./px.cjs";', ''],
    bare: ['import "./px.cjs";', 'export const pxv = [];'],
    lazyNamed: ['', 'export const pxv = import("./pxl.mjs").then((m) => m.v);'],
  }[use];
  files['pxu.mjs'] = `${body[0]}\n${LOG('eval:pxu')}\n${body[1]}\n`;
  if (use === 'require') files['pxr.cjs'] = 'const p = require("./px.cjs");\nexports.v = [p.pa, p.pg];\n';
  if (use === 'reexport') {
    files['pxw.mjs'] = 'import { pa, pg } from "./pxu.mjs";\nexport const pxv = [pa, pg];\n';
    from = './pxw.mjs';
  }
  if (use === 'lazyNamed') {
    files['pxl.mjs'] = `import { pa, pg } from "./px.cjs";\n${LOG('eval:pxl')}\nexport const v = [pa, pg];\n`;
    importer = 'eval:pxl';
  }
  files['d.mjs'] = `import { pxv } from "${from}";\nexport { pxv };\n${files['d.mjs']}`;
  return { module: 'px', use, importer, cjsMarker: 'eval:px' };
}

export function defaultFeatures() {
  return Object.fromEntries(Object.entries(FEATURE_VALUES).map(([k, vals]) => [k, vals[0]]));
}

/** Random features and output settings for the nightly exploration. */
export function randomRow(rng) {
  const pick = (a) => a[Math.floor(rng() * a.length)];
  const row = {};
  for (const [k, vals] of Object.entries({ ...CONFIG_VALUES, ...FEATURE_VALUES })) row[k] = pick(vals);
  if (row.format !== 'esm') row.splitting = 'off';
  if (row.format === 'esm') row.runMode = 'host';
  if (row.legacy === 'on') row.entry = 'esm';
  return row;
}

export function splitRow(row) {
  const config = {};
  const features = {};
  for (const [k, v] of Object.entries(row)) {
    if (k in CONFIG_VALUES) config[k] = v;
    else if (k in FEATURE_VALUES) features[k] = v;
  }
  return {
    config: {
      format: config.format ?? 'esm',
      splitting: config.splitting === 'on',
      treeshake: config.treeshake !== 'off',
      minify: config.minify === 'on',
      runMode: config.runMode ?? 'host',
    },
    features,
  };
}
