/**
 * 2026-12-24のレビューで見つかった8件の回帰テスト。
 * 元コードと出力を実行して結果を比べ、実行できない構文は出力の形と構文検査で確かめる。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import { minify } from '../dist/index.mjs';

type Options = Parameters<typeof minify>[1];

let serial = 0;
async function load(code: string): Promise<unknown> {
  serial += 1;
  return (await import(`data:text/javascript,${encodeURIComponent(code)}#${serial}`)).default;
}

/** モジュールとして実行し、`export default`の値を比べる。 */
async function sameModule(source: string, options: Options = {}): Promise<string> {
  const { code } = minify(source, { module: true, ...options });
  let actual: unknown;
  try {
    actual = await load(code);
  } catch (error) {
    assert.fail(`${String(error)}\n--- source\n${source}\n--- output\n${code}`);
  }
  assert.deepEqual(actual, await load(source), code);
  return code;
}

/** 関数の本体として実行し、scriptとmoduleの両方で戻り値を比べる。 */
function sameBody(body: string, options: Options = {}): string {
  const source = `(function(){${body}\n})()`;
  const expected = JSON.stringify(runInNewContext(source));
  let last = '';
  for (const module of [false, true]) {
    const { code } = minify(source, { module, ...options });
    let actual: unknown;
    try {
      actual = JSON.stringify(runInNewContext(code));
    } catch (error) {
      assert.fail(`${String(error)}\n--- source\n${source}\n--- output\n${code}`);
    }
    assert.equal(actual, expected, `${source}\n--- output\n${code}`);
    last = code;
  }
  return last;
}

const dep = `data:text/javascript,${encodeURIComponent('export default 1;export const named=2;')}`;
const json = 'data:application/json,1';

test('#1 an `import` key at module top level is not an import declaration', async () => {
  await sameModule('const make=(name)=>({import:name});export default make(5)');
  await sameModule('const tokens={import:2,benchmark:null};const sys={ready:false};let hit=0;if(sys.ready){hit=1}export default [Object.keys(tokens),hit]');
  await sameModule('const t={import(name){return name+1}};export default t.import(1)');
  await sameModule('const t={get import(){return 3},x:4};const value=t.import;export default [value,Object.keys(t)]');
  await sameModule('class A{import=1;static import(name){return name}}const inst=new A;export default [inst.import,A.import(7)]');
});

test('#1 real import declarations still bind their names', async () => {
  await sameModule(`import value,{named as other}from "${dep}";const local=3;export default [value,other,local]`);
  await sameModule(`import*as space from "${dep}";const local=3;export default [space.named,local]`);
  await sameModule(`import "${dep}";const local=3;export default local`);
  await sameModule(`const longName=await import("${dep}");export default [longName.named,typeof import.meta.url]`);
});

test('#2 a catch clause in an unbraced loop body sees the loop scope', () => {
  sameBody('const errors=[];for(const item of [1,2])try{throw item}catch(e){errors.push(e)}return errors');
  sameBody('const errors=[];for(const item of [1,2])try{throw 9}catch(e){errors.push(item)}return errors');
  sameBody('const errors=[];for(const item of [1,2])try{throw 9}catch{errors.push(item)}return errors');
  sameBody('const errors=[];for(const item of [1,2])try{throw [9]}catch([e]){var seen=e;errors.push(item,e)}return [errors,seen]');
  sameBody('const errors=[];for(let i=0;i<2;i++)try{throw i}catch(e){errors.push(e,i)}finally{errors.push(i)}return errors');
  sameBody('const errors=[];for(const key in {a:1,b:2})if(key)try{throw key}catch(e){for(const x of [e])try{throw x}catch(f){errors.push(e,f,key,x)}}return errors');
});

test('#3 the line break after a module name stays', async () => {
  const heads = [`import x from "${dep}"`, `import "${dep}"`, `export{named}from "${dep}"`, `export*from "${dep}"`,
    `import x,{named}from "${dep}"`, `export*as ns from "${dep}"`,
    `import x from "${json}" with { type: "json" }`, `import "${json}" with { type: "json" }`];
  const tails = ['(globalThis.hits.push(1))', '+globalThis.hits.push(1)', '-globalThis.hits.push(1)',
    '[1].map(v=>globalThis.hits.push(v))', '/a"b/.test(globalThis.hits.push(1))', '`${globalThis.hits.push(1)}`',
    'const local=globalThis.hits.push(1)', `import other from "${dep}"\n(globalThis.hits.push(other))`,
    'globalThis.hits.push(1)', '{globalThis.hits.push(1)}'];
  const scope = globalThis as unknown as { hits: number[] };
  for (const head of heads) {
    for (const tail of tails) {
      const source = `${head}\n${tail}\nexport default 7`;
      scope.hits = [];
      await sameModule(source);
      assert.deepEqual(scope.hits, [1, 1], source);
    }
  }
});

test('#3 the line break after a declaration without an initializer stays', () => {
  const tails: Array<[string, string]> = [
    ['(log.push(1))', ''], ['+log.push(1)', ''], ['-log.push(1)', ''], ['[1].map(v=>log.push(v))', ''],
    ['/a"b/.test(log.push(1))', ''], ['`${log.push(1)}`', ''], ['++count', 'log.push(count)'],
    ['(log.push(1)),log.push(2)', ''],
  ];
  for (const head of ['let timer', 'var timer', 'let first,timer', 'let first=1,timer', 'let first=[1,2],\ntimer',
    'let {first}={first:1},timer', 'var [first]=[1],timer', 'let first=function(){var inner\n(log.push(8))},timer;first&&0\nlet again']) {
    for (const [tail, more] of tails) {
      sameBody(`const log=[];let count=0;${head}\n${tail}\n${more};let after=5\nlet last=6;return [log,timer,after,last]`);
    }
  }
  /* 改行で終わった宣言の後ろの名前は、宣言された名前ではない。 */
  sameBody('let shared=1,log=[];(function(){let timer\n(log.push(1)),shared=2})();return [shared,log]');
});

test('#3 the line break after a label of break and continue stays', () => {
  for (const jump of ['break outer', 'continue outer', 'break', 'continue']) {
    for (const tail of ['(log.push(9))', '+log.push(9)', '[9].map(v=>log.push(v))', '/a"b/.test(log.push(9))', '`${log.push(9)}`']) {
      sameBody(`const log=[];outer:for(let i=0;i<2;i++){for(let j=0;j<2;j++){log.push([i,j]);if(j<1)${jump}\n${tail}}}return log`);
    }
  }
  /* 波括弧のないループ本体は、`break`の行で終わる。 */
  sameBody('const log=[],value=3;for(const item of [1,2])break\n(log.push(value));return log');
});

test('#3 a division after a line break is still a division', () => {
  sameBody('let a=12,b=3,g=2;let c=a\n/b/g;let d=(1,a)\n/b/g;return [c,d]');
  sameBody('let a=12,b=3,g=2;let c=1\na=5,b\n/b/g;return [a,b,c]');
  sameBody('const o={break:12,continue:6},b=3,g=2;return [o.break/b/g,o.continue\n/b/g]');
});

test('#4 an unterminated block comment never reads past its buffer', () => {
  /* 範囲外の読み取り自体はサニタイザで確かめる。ここでは、境界の長さで正常に終わることを確かめる。 */
  for (const lead of ['', 'x;', 'x;\n']) {
    for (let length = 0; length <= 70; length++) {
      for (const end of ['', '*', '**', '*/', '\n*', '\n*/', '\u2028*']) {
        const source = `${lead}/*${'a'.repeat(length)}${end}`;
        const closed = end.endsWith('*/');
        const expected = lead === '' ? '' : 'x;';
        assert.equal(minify(Buffer.from(source)).code.trim(), expected, JSON.stringify(source));
        if (closed) assert.equal(minify(Buffer.from(`${source}y`)).code.trim(), lead === '' ? 'y' : 'x;y');
      }
    }
  }
});

test('#4 the exact read boundary holds under a guarded allocator', { skip: process.platform !== 'darwin' || Boolean(process.env.CI) }, () => {
  /* libgmallocは割り当ての直後のページへの読み取りをSIGSEGVにする。 */
  const code = `import{minify}from ${JSON.stringify(new URL('../dist/index.mjs', import.meta.url).href)};
    for(let n=1;n<=6;n++){const s='/*'+'a'.repeat(16*n)+'*';const b=Buffer.allocUnsafeSlow(s.length);b.write(s);minify(b)}
    process.stdout.write('done')`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', env: { ...process.env, DYLD_INSERT_LIBRARIES: '/usr/lib/libgmalloc.dylib', MALLOC_STRICT_SIZE: '1' },
  });
  assert.equal(run.signal, null);
  assert.equal(run.stdout, 'done', run.stderr);
});

test('#5 define expands an object shorthand', () => {
  const define = { VERSION: '"1.0"', SUM: '1+2', 'process.env.X': '4' };
  const value = (source: string, options: Options = {}): unknown =>
    JSON.parse(JSON.stringify(runInNewContext(minify(source, { define, ...options }).code)));
  for (const options of [{}, { module: true }, { identifiers: false }, { syntax: false }]) {
    assert.deepEqual(value('({VERSION})', options), { VERSION: '1.0' });
    assert.deepEqual(value('({a:1,\nVERSION,SUM,b:2})', options), { a: 1, VERSION: '1.0', SUM: 3, b: 2 });
    assert.deepEqual(value('[{VERSION}]', options), [{ VERSION: '1.0' }]);
    assert.deepEqual(value('(f=>f({VERSION}))(x=>x)', options), { VERSION: '1.0' });
    assert.deepEqual(value('({a:{VERSION}}).a', options), { VERSION: '1.0' });
  }
});

test('#5 define leaves names that are declared or written to', () => {
  const define = { VERSION: '"1.0"' };
  const value = (source: string): unknown => JSON.parse(JSON.stringify(runInNewContext(minify(source, { define }).code)));
  assert.deepEqual(value('(function(VERSION){return {VERSION}})(3)'), { VERSION: 3 });
  assert.deepEqual(value('(function(){const {VERSION}={VERSION:4};return {VERSION}})()'), { VERSION: 4 });
  for (const pattern of ['({VERSION}={VERSION:6})', '[{VERSION}]=[{VERSION:6}]', '({a:{VERSION}}={a:{VERSION:6}})',
    '({VERSION=1}={VERSION:6})', '[[{VERSION}],globalThis.z]=[[{VERSION:6}]]', 'for({VERSION}of[{VERSION:6}]);']) {
    assert.equal(value(`${pattern};globalThis.VERSION`), 6, pattern);
  }
  assert.deepEqual(value('[globalThis.z=(function(){return {VERSION}})()]=[5];z'), 5);
});

test('#5 define replaces import.meta paths', async () => {
  const options = { module: true, define: { 'import.meta.env.DEV': 'false', 'import.meta.env.MODE': '"test"', of: '9' } };
  assert.equal(await load(minify('export default [import.meta.env.DEV,import.meta.env.MODE].join()', options).code), 'false,test');
  const folded = minify('let out=1;if(import.meta.env.DEV){out=2}export default out', options).code;
  assert.ok(!folded.includes('import.meta') && !folded.includes('2'), folded);
  assert.match(minify('console.log(import.meta.env.OTHER,import.meta.url)', options).code, /import\.meta\.env\.OTHER,import\.meta\.url/);
  assert.match(minify('import.meta.env.DEV=1', options).code, /import\.meta\.env\.DEV=1/);
  /* 予約語1語だけのキーは、これまでどおり置き換えない。 */
  assert.equal(await load(minify('let sum=0;for(const x of [1,2])sum+=x;export default sum', options).code), 3);
});

test('#5 a key named eval or with does not switch define and mangling off', () => {
  const options = { define: { DEBUG: 'false' } };
  for (const key of ['{eval:1}', '{eval(){return 1}}', '{with(a){return a}}', '{"x":1,eval:2}', '{\\u0065val:1}']) {
    const { code } = minify(`(function(){const longName=${key};if(DEBUG){sink("dev")}return [longName,longName]})()`, options);
    assert.ok(!code.includes('DEBUG') && !code.includes('longName') && !code.includes('dev'), code);
    new Script(code);
  }
  for (const body of ['eval("longName")', 'with(longName){}', 'const o={eval};o.eval("1")']) {
    assert.match(minify(`(function(longName){${body};return longName})(1)`, options).code, /longName/);
  }
  assert.equal(sameBody('const longName=4;return eval("longName")').includes('longName'), true);
});

test('#6 a brace after any operator opens an object literal', () => {
  const operators = ['%', '**', '*', '/', '^', '>', '>=', '<', '<=', '<<', '>>', '>>>', '&', '|', '&&', '||', '??', '==', '!=', '===', '!==', '+', '-'];
  for (const operator of operators) sameBody(`let count=3;return String(5 ${operator} { count }.count)`);
  for (const operator of ['*=', '**=', '%=', '/=', '^=', '<<=', '>>=', '>>>=', '&=', '|=', '+=', '-=', '&&=', '||=', '??=', '=']) {
    sameBody(`let count=3,total=5;total ${operator} { count }.count;return String(total)`);
  }
  sameBody('let count=3;switch(3){case { count }.count:return "hit"}return "miss"');
  sameBody('let count=3;switch(3){case({ count }.count):return "hit";default:{count=4}}return count');
  sameBody('let Klass=function(){this.a=1};return new { Klass }.Klass().a');
  sameBody('let count=3;return [void { count },delete { count }.count,typeof { count }]');
  sameBody('let count=3;return [...function*(){yield* { [Symbol.iterator]:function*(){yield count} }}()]');
  /* `=>`と`)`の後、文の先頭ではブロックのまま。 */
  sameBody('let count=3;const f=()=>{ count };if(count){ count }count++\n{ count }return [f(),count]');
  sameBody('let count=4,g=2;return 40 / { count }.count / g');
});

test('#7 the braces around a using declaration stay', () => {
  const blocked = [
    ['if(mk){using r=mk()}', /\{using [\w$]+=/], ['for(;mk;){using r=mk();}', /\{using [\w$]+=/], ['while(mk()){using r=mk();}', /\{using [\w$]+=/],
    ['async()=>{if(mk){await using r=mk()}}', /\{await using [\w$]+=/],
  ] as const;
  for (const [source, shape] of blocked) {
    for (const module of [false, true]) assert.match(minify(source, { module }).code, shape);
  }
  for (const [source, expected] of [
    ['if(a){using(b)}', 'if(a)using(b)'], ['if(a){using=b}', 'if(a)using=b'], ['if(a){using.x()}', 'if(a)using.x()'],
  ]) assert.equal(minify(source, {}).code, expected);
  assert.match(minify('async()=>{if(a){await using(b)}}', {}).code, /if\(a\)await using\(b\)/);
  assert.match(minify('async()=>{if(a){await b()}}', {}).code, /if\(a\)await b\(\)/);
});

test('#8 a default in a declared pattern is not a compound assignment', () => {
  for (const kind of ['const', 'let', 'var']) {
    for (const operator of ['+', '-', '*', '/']) {
      const { code } = minify(`(function(b,x){${kind} { a = a ${operator} b } = x;return a})(1,{a:5})`, {});
      assert.equal(runInNewContext(code), 5, code);
    }
    sameBody(`const b=1;${kind} { p:{ a = a + b } } = {p:{a:5}};return a`);
    sameBody(`const b=1;${kind} { p:[{ a = a + b }] } = {p:[{a:5}]};return a`);
    sameBody(`const b=1,out=[];for(${kind} { a = a + b } of [{a:5}])out.push(a);return out`);
  }
  assert.match(sameBody('let a=1,b=2;a = a + b;return a'), /\+=/);
  assert.match(sameBody('let a=1,b=2;{a = a + b}return a'), /\+=/);
});

test('review regression: later declarators shadow undefined after in and Array.of', () => {
  for (const init of ['"k" in {}', 'Array.of(1)', '"k" in\n{}', 'Array\n.of(1)', '1\n+ 2',
    '1\n!= 2', 'typeof\n0', 'null\n?? 1', 'true\n? 1 : 2', 'Array\n?.of(1)', '1 instanceof\nNumber']) {
    sameBody(`const x = ${init}, undefined = 7; return undefined;`);
  }
});

test('review regression: define preserves assignment and iteration targets', () => {
  const define = { VERSION: '"1.0"' };
  for (const source of ['[VERSION]=[6]', '({a:VERSION}={a:6})', 'for(VERSION of [6]);',
    'for([VERSION] of [[6]]);', 'for(VERSION in {6:0});']) {
    const { code } = minify(`${source};globalThis.VERSION`, { define });
    assert.equal(runInNewContext(code), source.includes(' in ') ? '6' : 6, code);
  }
  for (const source of ['[VERSION][0]', '({a:VERSION}).a', 'VERSION in {"1.0":1} ? VERSION : 0',
    'const o={};o[VERSION]=6;Object.keys(o)[0]', '[globalThis.x=VERSION]=[];x']) {
    const { code } = minify(source, { define });
    assert.equal(runInNewContext(code), '1.0', code);
  }
});

test('define preserves parenthesized writes and replaces parenthesized reads', () => {
  const define = { VERSION: '99' };
  for (const [source, expected] of [
    ['(VERSION)++', 4], ['++(VERSION)', 4], ['((VERSION))--', 2], ['--((VERSION))', 2],
    ['(VERSION) += 1', 4], ['((VERSION)) = 2', 2], ['((VERSION)) **= 2', 9],
    ['for ((VERSION) of [8]);', 8], ['for ((VERSION) in {x:1});', 'x'],
  ] as const) {
    const { code } = minify(`${source};globalThis.VERSION`, { define });
    assert.equal(runInNewContext(code, { VERSION: 3 }), expected, code);
  }
  assert.equal(runInNewContext(minify('((VERSION)) + 1', { define }).code), 100);
});

test('define scales linearly across sibling array elements', () => {
  const measure = (size: number) => {
    const source = `[${Array(size).fill('FLAG').join(',')}]`;
    const expected = Array(size).fill(7);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const { code } = minify(source, { define: { FLAG: '7' } });
      best = Math.min(best, performance.now() - start);
      assert.deepEqual(JSON.parse(code.replace(/;$/, '')), expected);
    }
    return best;
  };
  const small = measure(2000);
  const large = measure(16000);
  assert.ok(large <= 24 * small + 5, `8x elements took ${small}ms -> ${large}ms`);
});

test('define keeps __proto__ shorthand as an own property', () => {
  const { code } = minify('Object.keys({__proto__})', { define: { ['__proto__']: '7' } });
  assert.deepEqual(Array.from(runInNewContext(code)), ['__proto__'], code);
});

test('R3 #1 await continues an async arrow initializer across a newline', () => {
  sameBody('const g=async()=>await\n1,undefined=7;return undefined');
});

test('R3 #2 an arrow parameter shadows only its conditional branch', () => {
  for (const param of ['value', '(value)']) {
    sameBody(`function f(flag,value){return flag?${param}=>0:value}return f(false,7)`);
    sameBody(`function f(flag,value){return flag?${param}=>value?1:value:value}return [f(false,7),f(true)(0)]`);
  }
});

test('R3 #3 quoted import names retain their local aliases', async () => {
  await sameModule('import {"value" as undefined} from "data:text/javascript,export%20const%20value=7";export default undefined');
});

test('R3 #4 using and await using bind local names', async () => {
  const syncBody = 'using undefined=null;return undefined';
  const asyncModule = 'async function f(){await using undefined=null;return undefined}export default await f()';
  for (const source of [`function f(){${syncBody}}`, asyncModule]) {
    const { code } = minify(source, { module: true });
    assert.match(code, /using ([\w$]+)=null;return \1(?=[;}])/);
  }
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    sameBody(syncBody);
    await sameModule(asyncModule);
  }
  sameBody('let using=()=>1;using();using=2;return using');
});

test('R3 #9 a prefix update on the next line permits define substitution', () => {
  for (const op of ['++', '--']) {
    for (const expr of ['FLAG', '(FLAG)']) {
      const { code } = minify(`let n=0;const v=${expr}\n${op}n;v+n`, { define: { FLAG: '7' } });
      assert.equal(runInNewContext(code), op === '++' ? 8 : 6, code);
    }
    const { code } = minify(`(FLAG)${op};FLAG`, { define: { FLAG: '7' } });
    assert.match(code, /FLAG/);
  }
});

test('R3 #10 a named class after a unary operator keeps its name local', () => {
  for (const op of ['void', 'typeof', 'delete', 'new']) {
    sameBody(`const Named=7;function f(){${op}\nclass Named {};return Named}return f()`);
  }
});

test('R4 #5 named default declarations bind their names in the module', async () => {
  for (const decl of ['class undefined {}', 'function undefined() {}', 'async function undefined() {}']) {
    const { code } = minify(`export default ${decl}\nexport const alias = undefined;`, { module: true });
    const ns = await import(`data:text/javascript,${encodeURIComponent(code)}#${++serial}`);
    assert.equal(typeof ns.default, 'function', code);
    assert.equal(ns.alias, ns.default, code);
  }
});

test('R4 #6 import locals named from and as shadow defines', async () => {
  const options = { define: { from: '0', as: '0' } };
  for (const [clause, expr] of [['{"named" as from}', 'from'], ['{named as as}', 'as'], ['from, * as as', 'from + as.named']]) {
    await sameModule(`import ${clause} from "${dep}";export default ${expr}`, options);
  }
  await sameModule('import {as,from} from "data:text/javascript,export%20const%20as=2,from=3";export default as+from', options);
});

test('R4 #12 using is an assignment target in for (using of of)', () => {
  sameBody('function f(using, of){for(using of of)return using}return f(0,[7])');
});

test('R4 #13 a postfix update ends before a define on the next line', () => {
  for (const op of ['++', '--']) {
    const options = { define: { FLAG: '7' } };
    const { code } = minify(`let n=0;n${op}\nFLAG`, options);
    assert.equal(runInNewContext(code), 7, code);
    const prefix = minify(`${op}\nFLAG`, options);
    assert.match(prefix.code, /FLAG/);
  }
});

test('R5 #5 a class immediately after a switch label binds its name', () => {
  for (const label of ['case 0', 'default']) {
    sameBody(`switch(0){${label}:class undefined{} return typeof undefined}`);
    sameBody(`switch(0){${label}:class FLAG{} return typeof FLAG}`, { define: { FLAG: '0' } });
  }
});

test('R5 #13 a closure can read a binding introduced by a later direct eval', () => {
  const source = '(function(){const read=()=>FLAG;eval("var FLAG=7");return read()})()';
  const { code } = minify(source, { module: false, define: { FLAG: '0' } });
  assert.equal(runInNewContext(code), 7, code);
});

test('R5 #14 syntax compression preserves method bodies without identifier analysis', () => {
  for (const expr of ['null||', 'true&&', 'null??']) {
    sameBody(`const o=${expr}{if(v){return v}};return o.if(7)`, { identifiers: false, syntax: true });
  }
});

test('R5 #15 from after a quoted namespace export is a keyword', async () => {
  await sameModule(`const from=0;export * as "ns" from "${dep}";export default from`);
});

test('R6 #10 a class after do-while binds its name without a semicolon', () => {
  sameBody('do {} while(false) class undefined {} return typeof undefined');
  sameBody('do {} while(false) class FLAG {} return typeof FLAG', { define: { FLAG: '0' } });
});

test('R6 #17 a class expression in extends preserves the outer method body', () => {
  sameBody('class C extends class {} { if(v) { return v } } return new C().if(7)', {
    identifiers: false,
    syntax: true,
  });
});

test('R7 #9 class declarations after a property named var retain their binding', () => {
  sameBody('({}).var\nclass undefined{}\nreturn typeof undefined');
});

test('R7 #10 for header expressions bind their names locally', () => {
  sameBody('for(;class undefined{static x=undefined}.x;)return 1;return 0');
  sameBody('let outer=7;for(;function outer(){return typeof outer}()==="function";)return outer;return 0');
});

test('R7 #16 prefix updates preserve class methods and postfix updates end statements', () => {
  for (const op of ['++', '--']) {
    sameBody(`const o={x:${op}class {static n=0;if(v){return v}}.n};return o.x`, { identifiers: false, syntax: true });
    sameBody(`let n=0;n${op}\nclass undefined{}\nreturn [n,typeof undefined]`);
  }
});
