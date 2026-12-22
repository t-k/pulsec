import assert from 'node:assert/strict';
import test from 'node:test';
import pulsec from '../dist/index.mjs';

const css = '/*! license */\n.a {\n  color: #aabbcc;\n  margin: 0px;\n  width: calc(0px + 1em);\n}\n';
const minified = '/*! license */.a{color:#abc;margin:0;width:calc(0px + 1em)}';

function run(plugin, bundle) {
  plugin.generateBundle.handler({}, bundle);
  return bundle;
}

test('cssMinify is off by default', () => {
  assert.equal(pulsec().generateBundle, undefined);
  assert.equal(pulsec({ cssMinify: false }).generateBundle, undefined);
});

test('cssMinify runs after the other generateBundle hooks, where Vite emits its CSS', () => {
  assert.equal(pulsec({ cssMinify: true }).generateBundle.order, 'post');
});

test('cssMinify minifies .css assets given as text or bytes and keeps legal comments', () => {
  const bundle = run(pulsec({ cssMinify: true }), {
    'assets/a.css': { type: 'asset', fileName: 'assets/a.css', source: css },
    'assets/b.css': { type: 'asset', fileName: 'assets/b.css', source: new TextEncoder().encode(css) },
  });
  assert.equal(bundle['assets/a.css'].source, minified);
  assert.equal(bundle['assets/b.css'].source, minified);
});

test('cssMinify leaves JS chunks and other assets untouched', () => {
  const chunk = { type: 'chunk', fileName: 'index.js', code: 'const a = "  .a { }  ";\n' };
  const namedLikeCss = { type: 'chunk', fileName: 'chunk.css', code: '.a { }\n' };
  const html = { type: 'asset', fileName: 'index.html', source: '<style> .a { } </style>\n' };
  const bundle = run(pulsec({ cssMinify: true }), {
    'index.js': { ...chunk },
    'chunk.css': { ...namedLikeCss },
    'index.html': { ...html },
  });
  assert.deepEqual(bundle, { 'index.js': chunk, 'chunk.css': namedLikeCss, 'index.html': html });
});
