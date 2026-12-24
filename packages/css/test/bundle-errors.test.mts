import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleCss } from '../dist/index.mjs';

function failure(vfiles: Record<string, string>, entries = ['a.css']): Error {
  try {
    bundleCss({ entries, vfiles });
  } catch (error) {
    return error as Error;
  }
  return assert.fail('bundleCss succeeded');
}

test('a cycle is reported with its chain', () => {
  const { message, cause } = failure({ 'a.css': '@import "sub/b.css";', 'sub/b.css': '@import "../a.css";' });
  assert.match(message, /circular @import \(import cycle\): ".*a\.css" -> ".*sub\/b\.css" -> ".*a\.css"/);
  assert.doesNotMatch(message, /unresolved|condition/i);
  assert.ok(cause instanceof Error);
  assert.match(failure({ 'a.css': '@import "a.css";' }).message, /cycle/);
});

test('a missing file is reported with its importer', () => {
  const { message } = failure({ 'a.css': '/* x */\n@import "gone.css";' });
  assert.match(message, /Unresolved CSS import ".*gone\.css" imported from ".*a\.css" line 2 column 1/);
  assert.doesNotMatch(message, /cycle|condition/i);
  assert.match(failure({}).message, /Unresolved CSS entry ".*a\.css"/);
});

test('layer() and supports() are reported as unsupported conditions', () => {
  for (const condition of ['layer', 'layer(base)', 'LAYER(base)', 'supports(display: grid)', 'layer(a) screen']) {
    for (const target of ['"b.css"', 'url(b.css)', "url( 'b.css' )"]) {
      const { message } = failure({ 'a.css': `@import ${target} ${condition};`, 'b.css': '' });
      assert.match(message, /unsupported @import condition \(layer\(\) and supports\(\)/, target + ' ' + condition);
      assert.doesNotMatch(message, /cycle|unresolved/i);
    }
  }
  assert.equal(bundleCss({ entries: ['a.css'], vfiles: { 'a.css': '@import "b.css" layered;', 'b.css': 'b{x:y}' } }).code,
    '@media layered{b{x:y}}');
});

test('syntax and position problems are told apart', () => {
  for (const source of ['@import foo;', '@import url();', '@import "unfinished', '@import url("x);']) {
    assert.match(failure({ 'a.css': source }).message, /unsupported @import syntax/, source);
  }
  assert.match(failure({ 'a.css': 'a{x:y}@import "https://example.org/b.css";' }).message, /external @import position/);
});

test('control characters in a name are escaped', () => {
  const { message } = failure({ 'a.css': '@import "b\u001b.css";' });
  assert.ok(!message.includes('\u001b'));
  assert.match(message, /b\\u001b\.css/);
});

test('files on disk are diagnosed the same way', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'css-errors-'));
  try {
    writeFileSync(join(cwd, 'a.css'), '@import "gone.css";');
    assert.throws(() => bundleCss({ cwd, entries: ['a.css'] }), { code: 'ENOENT', message: /Unresolved CSS import/ });
    mkdirSync(join(cwd, 'gone.css'));
    assert.throws(() => bundleCss({ cwd, entries: ['a.css'] }), /Unreadable CSS \(EISDIR\) import/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
