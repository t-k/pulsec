import assert from 'node:assert/strict';
import test from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import { minify } from '../dist/index.mjs';

async function compare(body, module) {
  const source = module ? `export default (async function(){${body}\n})()` : `(async function(){${body}\n})()`;
  const run = async (code, tag) => module
    ? (await import(`data:text/javascript,${encodeURIComponent(code)}#${tag}`)).default
    : runInNewContext(code);
  const expected = await run(source, 'source');
  const output = minify(source, { module }).code;
  assert.deepEqual(await run(output, 'output'), expected, output);
}

for (const module of [false, true]) {
  const goal = module ? 'module' : 'script';

  test(`${goal} keeps var inside keyword-named methods`, async () => {
    for (const key of ['delete', 'catch', 'if', 'function']) {
      await compare(`let count=1; function outer(){count++;return {${key}(){var count=5;return count}}} return outer().${key}()+count`, module);
    }
  });

  test(`${goal} initializes the catch parameter when a var declaration shares its name`, async () => {
    for (const write of ['var caught=3;', 'var [caught]=[3];', 'for(var caught of [3]){}']) {
      for (const nested of [false, true]) {
        await compare(`let observed;try{throw 7}catch(caught){${nested ? '{'+write+'}' : write}observed=caught}return JSON.stringify([observed,caught])`, module);
      }
    }
  });

  test(`${goal} keeps labels after automatic semicolon insertion`, async () => {
    for (const before of ['n++', 'if(false)return', '`value${n}`']) {
      await compare(`function f(label){let n=1;${before}\nlabel:for(;;){break label}return n+label}return f(3)`, module);
    }
  });

  test(`${goal} scopes named function expressions after await and of`, async () => {
    await compare('const named=7;const r=await\nfunction named(){return 2}();for(const x of\nfunction named(){return [1]}())return JSON.stringify([r,x,named])', module);
  });
}

test('script HTML comments terminate at all four JavaScript line terminators', async () => {
  for (const nl of ['\n', '\r', '\u2028', '\u2029']) {
    await compare(`let value=1; <!-- value=8${nl}value++;${nl} --> value=9${nl}return value`, false);
    await compare(`let a=1,b=3;return a<!--b;${nl}`, false);
  }
});

test('a script closing comment can follow leading trivia or a line break inside a kept comment', () => {
  for (const source of ['  /*! heading */ --> ignored\n1', 'let a=1; /*! line\nbreak */ --> ignored\na']) {
    const expected = runInNewContext(source);
    const output = minify(source, { keepLegalComments: true }).code;
    assert.equal(runInNewContext(output), expected, output);
  }
});

test('script comment delimiters at end of input are removed', () => {
  for (const marker of ['<!--', '-->']) {
    const source = '1;\n'+marker;
    const output = minify(source).code;
    assert.equal(runInNewContext(output), runInNewContext(source));
    assert.ok(!output.includes(marker), output);
  }
});

test('HTML comment spellings in literals and separated operators keep their meaning', async () => {
  for (const module of [false, true]) {
    await compare("let a=2,b=4;return JSON.stringify(['<!--','-->',a < ! --b,a-->0])", module);
  }
  const source = 'export const x=1;<!-- comment\n';
  const load = code => import('data:text/javascript,'+encodeURIComponent(code));
  await assert.rejects(load(source), SyntaxError);
  await assert.rejects(load(minify(source,{module:true}).code), SyntaxError);
});

for (const [name, body] of [
  ['await division', 'function f(await,longName){return await / longName / 2}return f(12,3)'],
  ['yield division', 'function f(yield,longName){return yield / longName / 2}return f(12,3)'],
  ['for-of binding', 'function f(of){for(const await of [3])return await}return f(1)'],
  ['postfix update', 'function f(yield){yield++\nreturn yield}return f(4)'],
  ['nested generator', 'function f(yield){return JSON.stringify([yield,...function*(){yield 3}()])}return f(2)'],
  ['block after await', 'function f(await,longName){await\n{longName();}return 3}return f(1,()=>0)'],
  // The enclosing function is async: the name is plain again only inside the inner non-async function.
  ['await after a nested function closes', 'const g=function(await,longName){return await / longName / 2};return JSON.stringify([g(12,3), await /2/.source])'],
  ['await after a concise async arrow ends at ;', 'function f(await,longName){const g=async x=>await /1/.source;return JSON.stringify([await / longName / 1, typeof g])}return f(6,3)'],
  ['await after a concise async arrow ends at ,', 'function f(await,longName){const g=async x=>await x, h=await / longName / 1;return JSON.stringify([h, typeof g])}return f(6,3)'],
  ['await after a concise async arrow ends at a line break', 'function f(await,longName){let g=async x=>await x\nawait\n{longName()}return 2}return f(6,()=>0)'],
  ['await in a method named while', 'function f(await,longName){const o={async while(){return 1}};return await / longName / 1}return f(6,3)'],
  ['yield inside a non-generator arrow in a generator', 'function f(yield,longName){return JSON.stringify([...function*(){yield (() => yield / longName / 1)()}()])}return f(6,3)'],
  ['yield after a generator method', 'function f(yield,longName){const o={*g(){yield 1}};return JSON.stringify([yield / longName / 1,...o.g()])}return f(6,3)'],
  ['await before a static class field', 'function f(await,static){return JSON.stringify([class{x=await\nstatic y=1}.y,static])}return f(1,2)'],
]) {
  test(`sloppy contextual identifier in ${name}`, async () => {
    await compare(body, false);
  });
}

test('await and yield stay operators in async functions, generators and modules', async () => {
  for (const module of [false, true]) {
    await compare('async function g(x){return await /2/.source}function*h(){yield /3/.source}return JSON.stringify([await g(), ...h()])', module);
    await compare('const g=async x=>await\n/4/.source;return g()', module);
    await compare('const o={async *m(){yield await /5/.source}};for await (const v of o.m()) return v', module);
  }
});

// PICT pairwise table (container x word x follower x goal) from the coverage ledger m1.pict, with its
// seed rows. Node decides which rows are valid; each valid row must keep its result after minifying.
const contextualRows = [
  ['function', 'await', 'division', 'script'],
  ['generator', 'yield', 'division', 'script'],
  ['async', 'await', 'division', 'module'],
  ['conciseArrow', 'await', 'division', 'script'],
  ['function', 'yield', 'forOf', 'script'],
  ['async', 'yield', 'forOf', 'module'],
  ['async', 'yield', 'postfix', 'script'],
  ['generator', 'await', 'postfix', 'module'],
  ['blockArrow', 'await', 'forOf', 'module'],
  ['method', 'await', 'forOf', 'script'],
  ['function', 'yield', 'postfix', 'module'],
  ['blockArrow', 'yield', 'division', 'script'],
  ['method', 'yield', 'postfix', 'module'],
  ['generator', 'await', 'forOf', 'script'],
  ['conciseArrow', 'yield', 'postfix', 'module'],
  ['conciseArrow', 'await', 'forOf', 'script'],
  ['blockArrow', 'await', 'postfix', 'script'],
  ['method', 'yield', 'division', 'script'],
];

function contextualSource([container, word, follower, goal]) {
  const expr = follower === 'division' ? `${word} / d /g.length` : follower === 'postfix' ? `[${word}++, ${word}]` : null;
  const stmt = expr ? `return ${expr}` : `for (const ${word} of [d]) return ${word}`;
  const body = {
    function: `(function(){ ${stmt} })()`,
    conciseArrow: `(() => ${expr ?? `[d].map(${word} => ${word})[0]`})()`,
    blockArrow: `(() => { ${stmt} })()`,
    method: `({m(){ ${stmt} }}).m()`,
    generator: `(function*(){ ${stmt} })().next().value`,
    async: `(async function(){ ${stmt} })()`,
  }[container];
  const params = goal === 'module' ? 'd' : `${word}, d`;
  const args = goal === 'module' ? '3' : '6, 3';
  return `const g='ab';function outer(${params}){return ${body}}return JSON.stringify(await outer(${args}))`;
}

test('contextual await and yield across the pairwise table', async () => {
  let valid = 0;
  for (const row of contextualRows) {
    const body = contextualSource(row);
    const module = row[3] === 'module';
    const wrapped = module ? `export default (async function(){${body}\n})()` : `(async function(){${body}\n})()`;
    try {
      if (module) await import(`data:text/javascript,${encodeURIComponent(wrapped)}#pict-${valid}-${row.join('-')}`);
      else new Script(wrapped);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    valid++;
    await compare(body, module);
  }
  assert.ok(valid >= 10, `only ${valid} rows are valid JavaScript`);
});

test('a var in a class static block is a binding of that block', async () => {
  for (const module of [false, true]) {
    for (const body of [
      'let inner=6; function f(){class C{static{var inner=3; this.x=inner}} return [C.x,inner]} return JSON.stringify(f())',
      'let inner=6; class C{static{var inner=3; this.x=inner}} return JSON.stringify([C.x,inner])',
      'function f(){var a=1; class C{static{ if(true){var a=2} this.x=a } static y=a} return [C.x,C.y,a]} return JSON.stringify(f())',
      'function f(){let q=5; class C{static{ var w=q+1; this.x=w } static { var w=9; this.z=w+q }} return [C.x,C.z,typeof w]} return JSON.stringify(f())',
    ]) await compare(body, module);
  }
});

test('a slash after the body of a function expression divides', async () => {
  for (const module of [false, true]) {
    for (const body of [
      'let x=2; const v=`${function(){} / x / 2}`; return v',
      'let x=2; const v=function(){} / x / 2; return String(v)',
      'let x=2; let v; v=function(){} / x / 2; return String(v)',
      'let x=2; function mk(){ return function(){} / x / 2 } return String(mk())',
      'let x=2; const v=[function(){} / x / 2, (async function named(){} / x / 2)]; return String(v)',
      'let x=2; let r; for (const v of function(){} / x / 2 || [7]) r=v; return r',
      'let x=2; let r; switch(0){case function(){} / x / 2:break;default:r=2;} return r',
      'let x=2; return String(await\nfunction(){} / x / 2)',
      // A declaration ends a statement: a regular expression follows.
      'let x="x"; function d(){}\n/x/.test(x) && (x="y"); return x',
      'let x="x"; function g(){ return\nfunction f(){}\n/x/.test(x) } return String(g())',
    ]) await compare(body, module);
  }
});

test('a method on the line after a field named by a keyword is a method', async () => {
  for (const module of [false, true]) {
    for (const body of [
      'class C{return\nasync m(){const x=2;return await /x/.test("x")}} return (new C).m()',
      'class C{return\n*m(){const x=2;yield /x/.test("x")}} return (new C).m().next().value',
      'class C{return;async m(){const x=2;return await /x/.test("x")}} return (new C).m()',
      'class C{foo\nasync m(){const x=2;return await /x/.test("x")}} return (new C).m()',
      'class C{static\nasync m(){const x=2;return await /x/.test("x")}} return C.m()',
      'class C{static yield\nstatic *m(){const x=2;yield /x/.test("x")}} return C.m().next().value',
      // The line break between a field that holds an arrow function and a generator method stays.
      'class C{x=()=>{}\n*m(){yield 1}} return (new C).m().next().value',
      'class C{static x=()=>{}\nstatic *m(){yield 1}\n*["k"](){yield 2}} return String([C.m().next().value, (new C).k().next().value])',
      'let f=function(){return 6}\n* 2; return f',
    ]) await compare(body, module);
  }
});

test('the name of a class expression is bound inside the class only', () => {
  const run = (source, options) => String(runInNewContext(minify(source, { module: false, ...options }).code));
  // `define` replaces free names, and this name is not one.
  assert.equal(run('(class LongName {}).name.length > 0', { define: { LongName: '42' } }), 'true');
  assert.equal(run('(class LongName { static v = typeof LongName }).v + LongName', { define: { LongName: '42' } }), 'function42');
  // With keepNames the class keeps its name, whatever an outer binding of the same name becomes.
  assert.equal(run('function f(LongName){return (class LongName{}).name+LongName} f(7)', { keepNames: true }), 'LongName7');
  // References inside the class reach the class, not an outer binding of the same name.
  assert.equal(run('function f(){const A=1; const C=class A{static g(){return typeof A}}; return C.g()+A} f()'), 'function1');
  assert.equal(run('function f(){const B=class {}; const C=class K extends B{static n(){return K===C}}; return C.n()} f()'), 'true');
});
