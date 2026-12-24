import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCss, minifyCss, bundleCss } from '../dist/index.mjs';

test('nested rules and spans', () => {
  const ast = parseCss('@import "x";\n@media screen { a, :is(b,c) { color: red; & > i { x:y } } }');
  assert.deepEqual(ast.diagnostics, []);
  assert.equal(ast.rules[0].name, 'import');
  assert.equal(ast.rules[1].line, 2);
  const rule = ast.rules[1].rules[0];
  assert.deepEqual(rule.selectors, ['a', ':is(b,c)']);
  assert.equal(rule.rules[0].value, 'red');
  assert.equal(rule.rules[1].prelude, '& > i');
  for (const src of ['a{', 'a{x}', '}', '/*', 'a{x:"']) assert.ok(parseCss(src).diagnostics.length);
});
for (const row of readFileSync(new URL('./flags.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
  const [colors, zeroUnits, legalComments] = row.split(/\s+/).map(Number).map(Boolean);
  test('flags ' + row, () => assert.equal(minifyCss('/*! x */ /* gone */ a b { color: #aabbcc; margin: 0px; }', { colors, zeroUnits, legalComments }),
    (legalComments ? '/*! x */' : '') + 'a b{color:' + (colors ? '#abc' : '#aabbcc') + ';margin:' + (zeroUnits ? '0' : '0px') + '}'));
}
test('preserves context', () => {
  assert.equal(minifyCss('a{} #aabbcc :hover { content: "a  b"; width: calc(100% - 10px + 0em); x: 0% 0s 0ms 0deg 0em 0rem 0vw 0vh; & b {color:#aabbccdd;} }'),
    '#aabbcc :hover{content:"a  b";width:calc(100% - 10px + 0em);x:0% 0s 0ms 0deg 0em 0rem 0vw 0vh;& b{color:#abcd}}');
  assert.equal(minifyCss('@keyframes a { from {left:0px} }'), '@keyframes a{from{left:0px}}');
});
test('imports', () => {
  const options = { entries: ['a.css'], minify: true, vfiles: { 'a.css': '@import "sub/b.css";', 'sub/b.css': '@import url(c.css);b{x:url("img.png")}', 'sub/c.css': 'c{y:0em}' } };
  assert.equal(bundleCss(options).code, 'c{y:0em}b{x:url("sub/img.png")}');
  options.vfiles['sub/c.css'] = '@import "../a.css";';
  assert.throws(() => bundleCss(options), /cycl/i);
});
test('cli', () => {
  const dir = mkdtempSync(join(tmpdir(), 'css-'));
  try {
    const file = join(dir, 'a.css');
    writeFileSync(file, 'a { margin: 0px }');
    assert.equal(execFileSync(process.execPath, [join(import.meta.dirname, '../dist/bin/pulsec-css.mjs'), '--minify', file], { encoding: 'utf8' }).trim(), 'a{margin:0}');
  } finally { rmSync(dir, { recursive: true }); }
});

test('conditional groups and opaque URLs', () => {
  const css = '@layer theme { @supports (display: grid) { a { background: url("a  b#abc"); } } }';
  const layer = parseCss(css).rules[0];
  assert.equal(layer.name, 'layer');
  assert.equal(layer.rules[0].name, 'supports');
  assert.equal(layer.endColumn, css.length + 1);
  assert.equal(minifyCss(css), '@layer theme{@supports (display:grid){a{background:url("a  b#abc")}}}');
  assert.equal(minifyCss('a { color: #abcdee; x: 10px 0.0em; } @media print { b{} }'), 'a{color:#abcdee;x:10px 0.0em}');
});

test('different output base, media and external URLs', () => {
  const vfiles = {
    'src/main.css': '@import "https://example.org/a.css";@import url("theme.css") print;',
    'src/theme.css': 'a{background:url(../images/bg.png?v=1#x);mask:url(#local)}',
  };
  assert.equal(bundleCss({ entries: ['src/main.css'], vfiles, outdir: 'dist/css' }).code,
    '@import "https://example.org/a.css";@media print{a{background:url(../../images/bg.png?v=1#x);mask:url(#local)}}');
});

test('color flags only affect complete hashes in values', () => {
  const source = '#aabbcc{color:#aabbcc;other:#aabbccdd00;token:aabbcc}';
  for (let bits = 0; bits < 8; bits++) {
    const expected = bits & 2 ? source.replace('color:#aabbcc', 'color:#abc') : source;
    assert.equal(minifyCss(source, bits), expected);
  }
});

test('escaped quotes and delimiters stay opaque', () => {
  const css = String.raw`a b{content:"a\" ; } /* kept */";x:'it\'s';width:calc((100% - 0px) + 2em)}`;
  assert.equal(minifyCss(css), css);
  assert.equal(parseCss(css).rules[0].rules.length, 3);
});

test('virtual imports are closed and conditions respect tokens', () => {
  const run = (source: string) => bundleCss({ entries: ['src\\a.css'], vfiles: {
    'src/a.css': source, 'src/b.css': '\uFEFFb{x:url("my dir/i.png?q=/../x#z")}',
  }}).code;
  assert.throws(() => run('@import "../../../../../etc/shells";'), /unresolved/i);
  assert.equal(run('@import "b.css" /* ; */;c{d:e}'), 'b{x:url("src/my dir/i.png?q=/../x#z")}c{d:e}');
  for (const cond of ['layer(base)', 'supports(display:grid)']) {
    assert.throws(() => run('@import "b.css" ' + cond + ';'), /condition/i);
  }
  assert.match(run('@import "b.css" (foo:";");'), /^@media \(foo:";"\)\{/);
});

test('opaque tokens and typed zeros', () => {
  const source = String.raw`.\31  .b\+ .c\, .d\: .e{--x:0px;flex:0 0 0em;tab-size:0px;background:url(https://x/*.png);color:#ggbbcc}`;
  assert.equal(minifyCss(source), source);
  assert.deepEqual(parseCss(source).diagnostics, []);
});

test('CSS precedes the bundler in publish order', () => {
  const script = readFileSync(new URL('../../../scripts/publish-packages.mts', import.meta.url), 'utf8');
  assert.match(script, /'packages\/css'[\s\S]*'packages\/bundler'/);
});

test('late external imports fail and rewritten URLs are quoted', () => {
  const vfiles = {
    'my dir/a.css': 'a{x:url(i.png?q=/../b#c)}',
    'b.css': '@import url(https://example.org/x.css);b{x:y}',
  };
  assert.throws(() => bundleCss({ entries: Object.keys(vfiles), vfiles }), /import/i);
  assert.equal(bundleCss({ entries: Object.keys(vfiles).reverse(), vfiles, minify: true }).code,
    '@import url(https://example.org/x.css);b{x:y}a{x:url("my dir/i.png?q=/../b#c")}');
});

test('import trivia, malformed targets and order barriers', () => {
  const run = (source: string) => bundleCss({ entries: ['a.css'], vfiles: { 'a.css': source, 'b.css': 'b{x:y}' } }).code;
  for (const source of ['@import /* c */ "b.css";', '@import/**/url(b.css);'])
    assert.equal(run(source), 'b{x:y}');
  const external = '@import "https://example.org/b.css" layer(b);';
  for (const prefix of ['a{x:y}', '@import "b.css";', '@layer a{}', '@import "https://example.org/a.css";@layer a;'])
    assert.throws(() => run(prefix + external), /external @import position/);
  for (const prefix of ['@layer a,b;', '@charset "UTF-8";', '@charset "UTF-8";@layer a;/* c */'])
    assert.equal(run(prefix + external + 'a{x:y}'), prefix + external + 'a{x:y}');
  for (const target of ['foo', 'url(', 'url()', '"unfinished'])
    assert.throws(() => run('@import ' + target), /import/i);
});

test('URL rewrites retain escaped delimiters', () => {
  const source = String.raw`a{x:url("i\"j.png");y:url('i\'j.png');z:url(i\"j.png)}`;
  assert.equal(bundleCss({ entries: ['sub/a.css'], vfiles: { 'sub/a.css': source } }).code,
    String.raw`a{x:url("sub/i\"j.png");y:url('sub/i\'j.png');z:url("sub/i\"j.png")}`);
});

test('custom values and token boundaries', () => {
  const source = String.raw`a{--map:{color:red};color:blue;--empty:{};--x: ;width:0px\66 oo}`;
  assert.equal(minifyCss(source), source);
  assert.deepEqual(parseCss(source).diagnostics, []);
  assert.equal(minifyCss('@media screen and/**/(min-width:1px){a{x:y}}'), '@media screen and (min-width:1px){a{x:y}}');
});
