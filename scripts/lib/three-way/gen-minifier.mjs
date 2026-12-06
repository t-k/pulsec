/**
 * Minifier inputs for the three-way comparison.
 *   - legacyProgram: the original differential generator (scripts/verify-differential.mjs), a classic script.
 *   - fuzz3Program: the round-4..6 grammar fuzzer (scratchpad mc/fuzz3.cjs) in sloppy, async and module modes.
 *   - methodProgram: keyword-named async/generator methods with braceless await/yield bodies (mc/fuzzm.cjs).
 * The fuzzer bodies are kept as written so that their shapes stay comparable with earlier rounds.
 */
import { createRng, generateMinifierCase } from '../../verify-differential.mjs';

export function legacyProgram(seed) {
  const tc = generateMinifierCase(seed);
  return { name: `minifier-legacy-${seed}`, origin: 'legacy', kind: 'script', code: tc.code, options: { whitespace: true, syntax: true, identifiers: true } };
}

/* eslint-disable */
export function fuzz3Program(seed, MODE = 'sloppy', KL = false) {
  const rnd = createRng(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const chance = (p) => rnd() < p;
  const STRICT_BAD = ['await', 'yield', 'let', 'static', 'arguments'];
  const NAMES = ['alpha', 'beta', 'gamma', 'lbl', 'of', 'await', 'yield', 'async', 'let', 'get', 'set', 'static', 'arguments', 'named', 'shared', '__proto__', 'undefined']
    .filter(n => !(MODE === 'module' && STRICT_BAD.includes(n)))
    .filter(n => !(MODE === 'async' && n === 'await'));
  const cmt = () => pick([' /*!k*/ ', '\n/*!k*/', '/*!k*/\n', ' /*!a\nb*/ ', '\n/*!k*/\n', ' /*!k*/ /*!j*/\n']);
  const nl = () => (KL && chance(0.3)) ? cmt() : pick(['\n', '\n', ' ', ' ', '\n\n', ' /*c*/ ', ' //c\n']);
  const sep = () => (KL && chance(0.25)) ? pick(['', ';']) + cmt() : pick([';', ';', '\n', '\n', ';\n']);
  let depth = 0;
  function name() { return pick(NAMES); }
  function atom() {
    return pick([name, name, name, () => String(Math.floor(rnd() * 5)), () => '"s"', () => '`t${' + expr() + '}u`', () => '`${0, ' + name() + '}`',
      () => '[' + name() + ']', () => '({' + pick(['k', 'case', 'lbl', 'get', 'of']) + ':' + expr() + '})', () => '/x/', () => 'this', () => 'null',
      () => 'undefined', () => 'Object.keys({' + name() + '}).join()', () => 'Object.keys({' + name() + ', a: 1}).join()'])();
  }
  function expr() {
    if (depth > 4) return atom();
    depth++;
    try {
      return pick([
        atom, atom, atom,
        () => atom() + nl() + pick(['+', '-', '||', '&&', '??', ',', 'in', 'instanceof', '===', '<']) + nl() + expr(),
        () => expr() + nl() + '?' + nl() + expr() + nl() + ':' + nl() + expr(),
        () => pick(['++', '--']) + nl() + name(),
        () => { const n = name(); return pick(['++', '--']) + nl() + '{' + n + '}.' + n; },
        () => pick(['++', '--']) + nl() + '[' + name() + '][0]',
        () => pick(['++', '--']) + nl() + '(' + name() + ')',
        () => '[...(function*(){ yield' + nl() + expr() + nl() + '})()].length',
        () => MODE === 'async' ? '(await' + nl() + expr() + ')' : atom(),
        () => MODE === 'async' ? '(await' + nl() + 'function ' + name() + '(){' + stmts(1) + '}())' : atom(),
        () => name() + pick(['++', '--']),
        () => pick(['typeof', 'void', '!', '-', '+']) + nl() + expr(),
        () => '(' + expr() + ')',
        () => name() + nl() + '=' + nl() + expr(),
        () => name() + '(' + expr() + ')',
        () => name() + '.' + pick(['length', 'x', 'of', 'case', 'arguments']),
        () => name() + '[' + expr() + ']',
        () => '(function ' + pick(['', name()]) + '(' + params() + '){' + stmts(2) + '})' + pick(['', '(1,2)']),
        () => '(' + pick(['', 'async ']) + '(' + params() + ') => ' + pick([expr, () => '{' + stmts(2) + '}'])() + ')' + pick(['', '(1,2)']),
        () => '(' + name() + ' => ' + expr() + ')',
        () => 'function ' + pick(['', name()]) + '(){' + stmts(1) + '}' + pick(['', '()']),
        () => 'new (class { m(' + params() + '){' + stmts(1) + '} })().m(1)',
        () => '({ ' + pick(['m', 'm2', 'get m', 'async']) + '(){' + stmts(1) + '} })',
        () => { const h = header(); return '(' + pick(['(', '']) + name().replace(/^(.*)$/, '$1') + pick([')', '']) .replace(/^\)$/, ')') + ' => ' + h + ')'; },
        () => '[' + pick(['(' + name() + ')', name()]) + ' => ' + header() + HNL() + '][0]',
        () => 'new (class { ' + pick(KWF) + pick([' = ' + expr(), '']) + '\n m() { return ' + expr() + ' } })().m()',
        () => '(function () { ' + pick(['if (false) {}', 'if (false) { x_ = 1 }', 'if (false) {}\n']) + ' ' + pick(['"use strict"', "'use strict'", '"a"; "use strict"']) + pick([';', '\n']) + ' return this === undefined })()',
        () => nestedTmpl(),
        () => { const kw = pick(MKW); const isGen = chance(0.4); const isAsync = !isGen || chance(0.5);
          const v_ = chance(0.8) ? pick(['alpha', 'beta', 'gamma', 'named', 'shared']) : name();
          const head = pick(['for (let ' + v_ + ' = 0, n_ = 0; n_ < 1; n_++)', 'for (const ' + v_ + ' of [5])', 'for (let ' + v_ + ' in {k: 1})', 'if (1)', 'lbl_:', 'if (0) ; else']);
          const op = isGen && (!isAsync || chance(0.5)) ? 'yield' : 'await';
          const m = (isAsync ? 'async ' : '') + (isGen ? '*' : '') + kw + '(' + pick(['', name()]) + ') { ' + head + ' ' + op + '\n' + pick(['(r_.push(' + v_ + '))', 'r_.push(' + v_ + ')', '[r_.push(' + v_ + ')]']) + '; r_.push("end") }';
          const holder = pick(['({ ' + m + ' })', '({ a: 1, ' + m + ' })', 'new (class { ' + m + ' })()', '(class { static ' + m + ' })', 'new (class { x = 1;\n' + m + ' })()']);
          const key = kw.startsWith('"') ? kw : kw.startsWith('[') ? kw.slice(1, -1) : JSON.stringify(kw);
          const run = isGen && !isAsync ? '[...o_[' + key + ']()]' : isGen ? 'o_[' + key + ']().next()' : 'o_[' + key + ']()';
          return '((r_) => { const o_ = ' + holder + '; ' + run + '; return r_.map(v_ => typeof v_ === "function" ? "fn" : JSON.stringify(v_)).join() })([])'; },
        () => '(function () { const r_ = () => ' + pick(['undefined', '[undefined, ' + name() + ']', '(() => undefined)()']) + '; ' + pick(['eval("var undefined = 3")', 'eval("var " + "undefined = 3")', '{ eval("var undefined = 3") }', '0']) + '; return r_() })()',
        () => { const k = pick(KWF2); const f2 = pick(['longField = ' + expr(), 'longField', 'longField() { return ' + expr() + ' }', 'static longField = 1']); return '(c_ => [Object.keys(new c_()).join(), typeof new c_().longField, typeof c_.longField])(class { ' + k + pick(['', ' = ' + expr()]) + '\n' + f2 + ' })'; },
        () => '[...(function* () { ' + pick(['for (let ' + name() + ' = 0, n_ = 0; n_ < 1; n_++)', 'for (const ' + name() + ' of [5])', 'if (1)', 'lbl_:']) + ' yield\n' + expr() + '; return 1 })()].length',
        () => '((' + pick(['a_ = ' + name() + ', ', '']) + '{ ' + pick(['b_', name()]) + ' = ' + nestedTmpl() + ' } = {}) => ' + pick(['b_', name()]) + ')()',
        () => '(function ({ b_ = ' + nestedTmpl() + ' } = {}, c_ = ' + nestedTmpl() + ') { return [b_, c_] })()',
        () => '(() => { const { b_ = ' + nestedTmpl() + ' } = {}, c_ = ' + nestedTmpl() + '; return [b_, c_] })()',
        () => '({ k: ' + nestedTmpl() + ', m() { return ' + nestedTmpl() + ' } }).m()',
        () => 'new (class { f = ' + nestedTmpl() + '; m() { return this.f } })().m()',
        () => '(' + pick(['(' + name() + ')', name()]) + ' => ' + nestedTmpl() + ')(1)',
        () => '((p_ = 1) => { ' + pick(['if (false) {}', '']) + ' "use strict"; return p_ })()',
      ])();
    } finally { depth--; }
  }

  const HNL = () => pick([' ', ' ', '\n', '\n', '\n /*c*/ ', ' //c\n']);
  function header() {
    const body = '{ m() { return ' + expr() + ' } }';
    return pick([
      () => 'class' + HNL() + body,
      () => 'class' + HNL() + 'Kh' + HNL() + body,
      () => 'class' + HNL() + 'Kh' + HNL() + 'extends' + HNL() + 'Object' + HNL() + body,
      () => 'class' + HNL() + 'extends' + HNL() + '(0, Object)' + HNL() + body,
      () => 'class' + HNL() + 'extends' + HNL() + 'class {}' + HNL() + body,
      () => 'function' + HNL() + pick(['', 'fh']) + HNL() + '(' + params() + ')' + HNL() + '{ return ' + expr() + ' }',
      () => 'function' + HNL() + '*' + HNL() + 'gh' + HNL() + '()' + HNL() + '{ yield ' + expr() + ' }',
      () => 'async' + ' function' + HNL() + 'ah' + HNL() + '()' + HNL() + '{ return 1 }',
      () => '({ m' + HNL() + '()' + HNL() + '{ return ' + expr() + ' } })',
      () => '({ get' + HNL() + 'm' + HNL() + '()' + HNL() + '{ return ' + expr() + ' } })',
      () => '(() => { if (' + expr() + ')' + HNL() + '{ return ' + expr() + ' } return 0 })',
    ])();
  }
  let BV = 'alpha';
  const MKW = ['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'do', 'try', 'return', 'typeof', 'new', 'class', 'await', 'yield', 'get', 'static', 'async', 'm', '"if"', '["while"]'];
  const KWF2 = ['typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'class', 'var', 'let', 'const', 'function', 'async', 'await', 'yield', 'return', 'case', 'x', 'if'];
  const KWF = ['class', 'function', 'let', 'var', 'const', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'case', 'else', 'do', 'export', 'extends', 'async', 'static', 'get', 'x'];
  function nestedTmpl(d = 0) {
    const inner = d < 2 && chance(0.6) ? nestedTmpl(d + 1) : pick([name, () => name() + '(' + name() + ')', () => '(() => ' + name() + ')()', () => '0, ' + name()])();
    return '`' + pick(['', 'a']) + '${' + pick(['', '0, ', name() + ', ']) + inner + pick(['', ', ' + name()]) + '}' + pick(['', 'b']) + '`';
  }
  function params() {
    const k = Math.floor(rnd() * 3); const out = [];
    for (let i = 0; i < k; i++) out.push(name() + (chance(0.3) ? ' = ' + expr() : ''));
    return [...new Set(out.map(s => s.split(' ')[0]))].length === out.length ? out.join(', ') : '';
  }
  function stmt() {
    if (depth > 5) return expr();
    depth++;
    try {
      return pick([
        expr, expr, expr,
        () => pick(['var', 'let', 'const', 'var']) + ' ' + name() + ' = ' + expr() + (chance(0.3) ? ', ' + name() + ' = ' + expr() : ''),
        () => name() + ':' + nl() + pick(['for(;;){' + stmts(1) + sep() + 'break' + pick([' ', ' ', '\n']) + pick(NAMES) + sep() + '}', '{' + stmts(2) + '}', 'for(;;){break}']),
        () => 'function ' + name() + '(' + params() + '){' + stmts(2) + '}',
        () => 'async function ' + name() + '(){}',
        () => 'class ' + pick(['Kls', 'named']) + '{}',
        () => 'if (' + expr() + ') ' + pick([() => '{' + stmts(2) + '}', stmt, () => 'return' + pick([' ', '\n']) + expr()])() + (chance(0.3) ? sep() + ' else ' + stmt() : ''),
        () => 'switch (' + expr() + ') { case ' + nl() + expr() + ':' + nl() + stmts(1) + sep() + ' case ' + expr() + ': default: ' + stmts(1) + '}',
        () => '{' + stmts(2) + '}',
        () => 'return' + pick([' ', ' ', '\n']) + expr(),
        () => 'for (var i_ = 0; i_ < 2; i_++) ' + pick([() => '{' + stmts(1) + '}', expr])(),
        () => 'for (const ' + name() + ' of [1]) {' + stmts(1) + '}',
        () => 'for (const ' + name() + ' of' + nl() + '[' + expr() + ']) {' + stmts(1) + '}',
        () => 'for (const ' + name() + ' of' + nl() + 'function ' + name() + '(){ return [1] }()) {' + stmts(1) + '}',
        () => name() + pick(['++', '--']) + nl() + pick([() => '{' + stmts(2) + '}', () => '[' + name() + ']', () => '(' + name() + ')'])(),
        () => name() + ' = ' + pick(['', 'async ']) + '() => {' + stmts(1) + '}' + nl() + pick(['(' + name() + ')', '[' + name() + ']', '+' + name(), '-' + name(), '`t`', '/x/']),
        () => 'return' + nl() + pick([() => '{' + name() + ': function ' + name() + '(){}}', () => 'function ' + name() + '(){}', expr])(),
        () => 'try {' + stmts(1) + '} catch (' + name() + ') {' + stmts(1) + '}',
        () => 'do ' + stmt() + sep() + ' while (0)',
        () => { const head = pick(['for (let ' + name() + ' = 0, n_ = 0; n_ < 1; n_++)', 'for (const ' + name() + ' of [5, 6])', 'for (let ' + name() + ' in {a: 1})', 'if (' + expr() + ')', 'if (0) ; else', 'lbl_:']); return head + ' ' + pick(['await', 'await /*c*/', MODE === 'async' ? 'await' : 'yield']) + '\n' + expr(); },
        () => MODE === 'sloppy' ? 'with (' + pick(['{undefined: 9, alpha: 8}', '{__proto__: null, beta: 3}', name()]) + ') ' + pick([() => '{' + stmts(2) + '}', stmt])() : expr(),
        () => 'shared = ' + pick(['(' + name() + ')', name()]) + ' => ' + header(),
        () => 'shared = ' + name() + ' => ' + pick(['({ class: 1 }).class', name(), name() + '.class']) + '\n{ ' + stmts(1) + ' }',
      ])();
    } finally { depth--; }
  }
  function stmts(max) {
    const k = 1 + Math.floor(rnd() * max); const out = [];
    for (let i = 0; i < k; i++) out.push(stmt());
    let s = '';
    for (const x of out) s += x + sep();
    return s;
  }
  function program() {
    depth = 0;
    const decl = NAMES.filter(n => n !== 'arguments' && n !== 'let');
    const locals = decl.map(n => n + ' = ' + pick(['1', '[3]', '"q"', 'function(){ return 4 }', '{x: 5}'])).join(', ');
    const types = NAMES.filter(n => n !== 'arguments').map(n => 'typeof ' + n).join(', ');
    const body = 'function outer(' + params() + '){' + stmts(4) + '}\nvar r_; try { r_ = outer(1, [2]); } catch (e_) { r_ = "T:" + e_.name; }\n';
    if (MODE === 'module') return 'var ' + locals + ';\n' + body + 'globalThis.R_ = [typeof r_ === "function" ? "fn" : r_, ' + types + '];';
    if (MODE === 'async') return 'return (async function wrap(let) { var ' + locals + ';\nasync ' + body.replace('r_ = outer(1, [2])', 'r_ = await outer(1, [2])') + 'return [typeof r_ === "function" ? "fn" : r_, ' + types + '];\n})(7);';
    return 'return (function wrap(let) { var ' + locals + ';\n' + body + 'return [typeof r_ === "function" ? "fn" : r_, ' + types + '];\n})(7);';
  }
  const code = program();
  return { name: `minifier-fuzz3-${MODE}${KL ? '-kl' : ''}-${seed}`, origin: 'fuzz3', kind: MODE === 'module' ? 'module' : 'body', code, options: { module: MODE === 'module', keepLegalComments: KL } };
}

export function methodProgram(seed, MODE = 'sloppy') {
  const rnd = createRng(seed);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const chance = (p) => rnd() < p;
  const MKW = ['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'do', 'try', 'return', 'typeof', 'new', 'class', 'await', 'yield', 'get', 'set', 'static', 'async', 'm', 'constructor2', '"if"', '["while"]', '[`for`]', '0'];
  const VARS = ['alpha', 'beta', 'gamma'];
  function probe() {
    const kw = pick(MKW); const isGen = chance(0.4); const isAsync = !isGen || chance(0.5);
    const v = pick(VARS);
    const head = pick([`for (let ${v} = 0, n_ = 0; n_ < 1; n_++)`, `for (const ${v} of [5])`, `for (let ${v} in {k: 1})`, 'if (1)', 'lbl_:', 'if (0) ; else', `for (let ${v} = 0, n_ = 0; n_ < 1; n_++) if (1)`]);
    const op = isGen && (!isAsync || chance(0.5)) ? 'yield' : 'await';
    const nl = pick(['\n', '\n\n', ' /*c*/\n', ' //c\n']);
    const nxt = pick([`(r_.push(${v}))`, `r_.push(${v})`, `[r_.push(${v})]`, `+r_.push(${v})`, `\`\${r_.push(${v})}\``]);
    const mods = (isAsync ? 'async ' : '') + (isGen ? '*' : '');
    const m = `${mods}${kw}(${pick(['', 'p_'])}) { ${head} ${op}${nl}${nxt}; r_.push("end") }`;
    const sep = mods.includes('*') || kw.startsWith('[') ? ';\n' : pick([';', '\n', ';\n']);
    const holder = pick([`({ ${m} })`, `({ a: 1, ${m} })`, `new (class { ${m} })()`, `(class { static ${m} })`, `new (class { x = 1${sep}${m} })()`, `new (class { typeof${sep === ';' ? ';' : '\n'}${m} })()`]);
    const key = kw.startsWith('"') ? kw : kw.startsWith('[') ? kw.slice(1, -1).replace(/`/g, '"') : JSON.stringify(kw);
    const run = isGen && !isAsync ? `[...o_[${key}]()]` : isGen ? `o_[${key}]().next()` : `o_[${key}]()`;
    return `((r_) => { const o_ = ${holder}; ${run}; return r_.join() })([])`;
  }
  function program() {
    const outerAsync = MODE === 'async' && chance(0.5);
    const body = `var ${VARS.map(x => `${x} = "${x}0"`).join(', ')}; return [${probe()}, ${probe()}];`;
    return `return (${outerAsync ? 'async ' : ''}function wrap() { ${body} })();`;
  }
  return { name: `minifier-methods-${MODE}-${seed}`, origin: 'fuzzm', kind: 'body', code: program(), options: { module: false } };
}
