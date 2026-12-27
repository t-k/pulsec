import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCss, minifyCss, bundleCss } from '../dist/index.mjs';

function rows(name: string): Record<string, string>[] {
  const [head, ...lines] = readFileSync(new URL(`./${name}.tsv`, import.meta.url), 'utf8').trim().split(/\r?\n/).map(line => line.split('\t'));
  return lines.map(cells => Object.fromEntries(head.map((key, i) => [key, cells[i]])));
}
const run = (vfiles: Record<string, string>, entries = ['a.css'], minify = false) => bundleCss({ entries, vfiles, minify }).code;

const NEXT = '.next{color:red}';
/** What a file leaves open, and how it reads once it is closed. */
const TAILS: Record<string, [source: string, closed: string]> = {
  comment: ['b{x:y}/* tail', 'b{x:y}/* tail*/'],
  string: ['b{x:"y', 'b{x:"y"}'],
  url: ['b{x:url(#y', 'b{x:url(#y)}'],
  quotedUrl: ['b{x:url("#y', 'b{x:url("#y")}'],
  paren: ['b{x:f([y', 'b{x:f([y])}'],
  block: ['@supports (x:y){b{x:y', '@supports (x:y){b{x:y}}'],
  semicolon: ['@layer reset,base', '@layer reset,base;'],
  escape: ['b{x:"y\\', 'b{x:"y"}'],
  badString: ['b{x:"y\n}c{x:y', 'b{x:"y\n}c{x:y}'],
  strayEnd: ['b{x:y};', 'b{x:y}'],
  rule: ['b{x:y}c:hover', 'b{x:y}'],
};

for (const { tail, join, minify } of rows('boundary')) {
  test(`#1 file boundary: ${tail} ${join} minify=${minify}`, () => {
    const [source, closed] = TAILS[tail];
    const files = { 'b.css': source, 'a.css': (join === 'import' ? '@import "b.css";' : join === 'media' ? '@import "b.css" print;' : '') + NEXT };
    const code = run(files, join === 'entries' ? ['b.css', 'a.css'] : ['a.css'], minify === '1');
    const kept = minify === '1' ? closed.replace('/* tail*/', '') : closed;
    assert.equal(code, (join === 'media' ? `@media print{${kept}}` : kept) + (join === 'entries' && minify === '0' ? '\n' : '') + NEXT);
    assert.equal(parseCss(code).rules.at(-1)?.prelude, '.next');
  });
}

test('#1 an unfinished escape outside strings is completed', () => {
  assert.equal(run({ 'b.css': 'b{x:y\\', 'a.css': '@import "b.css";' + NEXT }), 'b{x:y\\\uFFFD}' + NEXT);
});

test('#1 a stray delimiter cannot leave the @media around its file', () => {
  const code = run({ 'a.css': '@import "b.css" print;', 'b.css': 'a{x:y}}b{x:y}c{x:y};d{x:y}e{x:y}' });
  assert.equal(code, '@media print{a{x:y})b{x:y}c{x:y})d{x:y}e{x:y}}');
});

const BEFORE: Record<string, string> = {
  nothing: '', charset: '@charset "UTF-8";', layerStatement: '@layer x, y;', layerBlock: '@layer x{b{x:y}}', rule: 'b{x:y}',
  import: '@import "https://example.org/0.css";', importLayer: '@import "https://example.org/0.css";@layer x;', strayPrelude: '@layer x;;',
};
for (const { before, inside, target, end } of rows('position')) {
  test(`#2 #3 @import position: ${before} ${inside} ${target} ${end}`, () => {
    const statement = `@import "${target === 'local' ? 'b.css' : 'https://example.org/1.css'}"` + (end === 'semicolon' ? ';' : end === 'missing' ? '\n.foo{color:red;margin:0}' : '');
    const source = BEFORE[before] + (inside === 'top' ? statement : `@media print{${statement}}`);
    const valid = inside === 'top' && end !== 'missing' && ['nothing', 'charset', 'layerStatement', 'import'].includes(before);
    if (!valid) {
      assert.throws(() => run({ 'a.css': source, 'b.css': 'b{x:y}' }), /unsupported (external )?@import (position|syntax)|syntax error/);
      return;
    }
    assert.equal(run({ 'a.css': source, 'b.css': 'b{x:y}' }), BEFORE[before] + (target === 'local' ? 'b{x:y}' : '@import "https://example.org/1.css";'));
  });
}

test('#2 rejected imports name their cause', () => {
  const cause = (source: string) => {
    try {
      run({ 'a.css': source, 'b.css': 'b{x:y}' });
    } catch (error) {
      return (error as Error).message;
    }
    return assert.fail('bundled: ' + source);
  };
  assert.match(cause('a{x:y}\n@import "b.css";'), /unsupported @import position .* in ".*a\.css" line 2 column 1/);
  assert.match(cause('/* 日本語 */@media print{@import "b.css";}'), /unsupported @import position/);
  assert.match(cause('/* 日本語 */@import "b.css"\n.foo{}'), /missing ";"/);
  assert.match(cause('@import "b.css"\n@import "b.css";'), /CSS bundle failed/);
  assert.match(cause('@import "b.css";;@import "b.css";'), /syntax error in ".*a\.css" line 1 column 17: Unexpected ;/);
  assert.match(cause('@import "b.css" (min-width:1px;a{x:y}'), /CSS bundle failed/);
});

test('#3 the order of external imports holds across files', () => {
  const ext = (n: number) => `@import "https://example.org/${n}.css";`;
  assert.equal(run({ 'a.css': '@import "b.css";' + ext(2) + 'a{x:y}', 'b.css': '@charset "UTF-8";' + ext(1) }), '@charset "UTF-8";' + ext(1) + ext(2) + 'a{x:y}');
  assert.throws(() => run({ 'a.css': '@import "b.css";' + ext(2), 'b.css': ext(1) + '@layer x;' }), /external @import position/);
  assert.throws(() => run({ 'a.css': '@import "b.css" print;', 'b.css': ext(1) }), /external @import position/);
});

/** Each file imports the next one twice. */
function chain(depth: number, leaf: string, conditions = ['', '']): Record<string, string> {
  const files: Record<string, string> = { [depth + '.css']: leaf };
  for (let i = 0; i < depth; i++) {
    files[i + '.css'] = conditions.map(condition => `@import "${i + 1}.css"${condition};`).join('') + `.r${i}{x:y}`;
  }
  return files;
}

test('#4 repeated imports keep the last copy and stay linear', () => {
  const code = run(chain(100, 'z{x:y}'), ['0.css']);
  assert.equal(code, 'z{x:y}' + Array.from({ length: 100 }, (_, i) => `.r${99 - i}{x:y}`).join(''));
  assert.equal(run({ 'a.css': '@import "t.css";@import "b.css";@import "t.css";', 't.css': 't{x:y}', 'b.css': 'b{x:y}' }), 'b{x:y}t{x:y}');
  assert.equal(run({ 'a.css': '@import "t.css";a{x:y}', 'b.css': '@import "t.css";b{x:y}', 't.css': 't{x:y}' }, ['a.css', 'b.css'], true), 'a{x:y}t{x:y}b{x:y}');
});

test('#4 copies under other conditions, with layers or external imports are kept', () => {
  assert.equal(run({ 'a.css': '@import "t.css" print;@import "t.css" screen;@import "t.css" print;', 't.css': 't{x:y}' }), '@media screen{t{x:y}}@media print{t{x:y}}');
  const layered = { 'a.css': '@import "t.css";@import "b.css";@import "t.css";', 't.css': '@layer t{t{x:y}}', 'b.css': '@layer b{b{x:y}}' };
  assert.equal(run(layered), '@layer t{t{x:y}}@layer b{b{x:y}}@layer t{t{x:y}}');
  assert.equal(run({ ...layered, 't.css': '@l\\61yer t{t{x:y}}' }).split('t{x:y}').length, 3);
  assert.equal(run({ 'a.css': '@import "t.css";@import "t.css";', 't.css': '@import "https://example.org/";' }), '@import "https://example.org/";'.repeat(2));
});

test('#4 graphs that still grow exponentially hit a limit', () => {
  assert.throws(() => run(chain(100, '@layer z{z{x:y}}'), ['0.css']), /size or nesting limit/);
  assert.throws(() => run(chain(100, 'z{x:y}', [' print', ' screen']), ['0.css']), /size or nesting limit/);
});

test('#4 each file is read once', () => {
  let reads = 0;
  const vfiles = Object.defineProperty({ 'a.css': '@import "t.css" print;@import "t.css" screen;' } as Record<string, string>, 't.css', {
    enumerable: true, get() { reads++; return 't{x:y}'; },
  });
  run(vfiles);
  assert.equal(reads, 1);
});

test('#5 removed comments never merge tokens', () => {
  for (const source of [
    'a{flex:1/**/.5}', String.raw`a{font-family:foo/**/\62 ar}`, 'a{x:1//**/*2}b{c:d}', 'a{x:-/**/-b}', 'a{x:--/**/>}', 'a{x:#/**/abc}',
    'a{x:@/**/abc}', 'a{x:1/**/%}', 'a{x:+/**/1}', 'a{x:./**/5}', 'a{x:1/**/e3}', 'a/**/b{x:y}', 'a{x:</**/!--}', String.raw`a{x:\62/**/c}`,
  ]) assert.equal(minifyCss(source), source);
  for (const [source, expected] of [
    ['a/**/:hover/**/,/**/b{x/**/:/**/f(/**/1/**/,/**/2/**/)/**/}', 'a:hover,b{x:f(1,2)}'],
    ['a /**/ b{x:1/**/ /**/2;y:1/**//**/2}', 'a b{x:1 2;y:1/**/2}'],
    ['a{x:"b"/**/"c"/**/d}', 'a{x:"b""c"d}'],
    ['a: :hover{x:y}', 'a: :hover{x:y}'],
  ]) assert.equal(minifyCss(source), expected);
  assert.equal(minifyCss('a{x:1/*!k*/.5}', { legalComments: 'inline' }), 'a{x:1/*!k*/.5}');
});

test('#6 stray delimiters keep invalidating the next rule', () => {
  for (const [source, stray, column] of [
    ['a{x:y};b{z:w}', ';', 7], ['a{x:y}}b{z:w}', '}', 7], ['a{x:y};;}b{z:w}c{x:y}', ';', 7], ['@layer a;;b{z:w}', ';', 10], ['a;b{z:w}', ';', 2],
  ] as const) {
    assert.equal(minifyCss(source), source);
    assert.deepEqual(parseCss(source).diagnostics, [{ message: 'Unexpected ' + stray, line: 1, column }], source);
  }
  assert.deepEqual(parseCss('a{x:y};b{z:w}').rules.map(rule => rule.prelude), ['a', ';b']);
  // Inside a block, ";" is an empty declaration.
  assert.equal(minifyCss('@media print{a{x:y};b{z:w;;}}'), '@media print{a{x:y}b{z:w}}');
  // With no rule left to invalidate it can go.
  assert.equal(minifyCss('a{x:y}; /* c */ }'), 'a{x:y}');
  assert.equal(parseCss('a{x:y};').rules.length, 1);
  assert.equal(parseCss('a{x:y};').diagnostics.length, 1);
});

test('mismatched brackets do not close each other', () => {
  assert.equal(run({ 'b.css': 'b{x:(]}', 'a.css': '@import "b.css";' + NEXT }, ['a.css'], true), 'b{x:(]})}' + NEXT);
});

test('strings end at an unescaped newline', () => {
  for (const newline of ['\n', '\r\n', '\r', '\f']) {
    assert.deepEqual(parseCss(`a{x:"b\\${newline}c"}`).diagnostics, [], JSON.stringify(newline));
    assert.equal(parseCss(`a{x:"b${newline};}c{d:e}`).rules.length, 2, JSON.stringify(newline));
    // The newline that ends a bad string has to stay.
    assert.match(minifyCss(`a{x:"b${newline};}c{d:e}`), /^a\{x:"b\n ?\}c\{d:e\}$/);
  }
});

test('image-set rebases string candidates and leaves type strings alone', () => {
  const source = `a{background:image-set("img.png" 1x,url(img2.png) 2x, /*c*/ 'hi.png?v#x' type("image/png") 3x);content:"img.png"}`;
  const { code } = bundleCss({ entries: ['src/a.css'], vfiles: { 'src/a.css': source }, outdir: 'dist' });
  assert.equal(code, source.replace('img.png', '../src/img.png').replace('img2.png', '../src/img2.png').replace('hi.png', '../src/hi.png'));
});

test('hex shortening respects escaped hash continuations', () => {
  const source = String.raw`a{color:#aabbcc\64 d}`;
  assert.equal(minifyCss(source), source);
  assert.equal(minifyCss('a{color:#aabbcc}'), 'a{color:#abc}');
});

test('quoted URL trivia and escaped absolute image candidates survive rebasing', () => {
  const source = String.raw`a{background:image-set("\2f logo.png" 1x,url("hi.png"/*hi*/ /*x*/) 2x,"\23 icon" 3x,"https\3a //example.org/i" 4x,url("\/root") 5x)}`;
  const { code } = bundleCss({ entries: ['src/a.css'], vfiles: { 'src/a.css': source }, outdir: 'dist' });
  assert.equal(code, source.replace('hi.png', '../src/hi.png'));
});

test('relative colons rebase while URI schemes stay external', () => {
  const source = 'a{x:url("./a\\3a b.png");y:url("a+1.-:b")}';
  assert.equal(run({ 'src/a.css': source }, ['src/a.css']), 'a{x:url("src/a:b.png");y:url("a+1.-:b")}');
});

test('resolve CSS escapes before looking up imported styles', () => {
  assert.match(run({ 'a.css': '@import "b\\2e css";', 'b.css': NEXT, 'b/2e css': '.wrong{x:y}' }), /\.next/);
  assert.match(run({ 'a.css': '@import "sub\\2f \\1f600.css";', 'sub/😀.css': NEXT }), /\.next/);
});

test('escaped URL names protect fragments and support rebasing', () => {
  for (const name of ['u\\72l', '\\75 rl', 'ur\\6c ']) {
    const source = 'a{x:' + name + '(#aabbcc)}';
    assert.equal(minifyCss(source), source);
    assert.match(run({ 'src/a.css': source.replace('#aabbcc', 'x.png') }, ['src/a.css']), /src\/x\.png/);
  }
});

test('quoted URL comments do not terminate the URL', () => {
  const source = 'a{x:url("x"/*){}*/);color:#aabbcc}';
  assert.equal(minifyCss(source), source.replace('#aabbcc', '#abc'));
});

// R6 coverage ledger. Extend URL rebasing with scheme ambiguity and escaped
// separators (#18–19), external imports with queries (#20), and file tails (#21).
test('rebasing preserves relative schemes and normalizes decoded separators', () => {
  const code = run({ 'a.css': String.raw`a{x:url("./a:b.png");y:url("dir\2f file/../a.png")}` });
  assert.ok(code.includes('"./a:b.png"'));
  assert.ok(code.includes('"dir/a.png"'));
});

test('query-only imports are external', () => {
  assert.match(run({ 'a.css': '@import "?theme=dark";' }), /\?theme=dark/);
});

test('close a trailing quoted URL comment before the next sheet', () => {
  const code = run({ 'a.css': 'a{background:url("x"/*', 'b.css': NEXT }, ['a.css', 'b.css']);
  assert.ok(code.includes('/*' + '*/)}'));
  assert.ok(code.includes(NEXT));
});

test('R7 #17 same-directory URLs retain a path before queries and fragments', () => {
  const source = String.raw`a{x:url(".\2f ?icon");y:url(./#frag);z:url(.);w:url(?icon)}`;
  const { code } = bundleCss({ entries: ['app/a.css'], vfiles: { 'app/a.css': source }, outdir: 'app' });
  assert.equal(code, 'a{x:url("./?icon");y:url(./#frag);z:url(./);w:url(?icon)}');
});

test('R7 #18 rewritten URLs escape control bytes and terminate hex escapes', () => {
  const source = String.raw`a{x:url(icon\7f .png);y:url("icon\1 face.png")}`;
  assert.equal(run({ 'src/a.css': source }, ['src/a.css']), String.raw`a{x:url(src/icon\7f .png);y:url("src/icon\1 face.png")}`);
});
