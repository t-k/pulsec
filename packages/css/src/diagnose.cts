'use strict';

import type { CssBundleOptions, CssParseResult, CssRule } from '../index.d.cts';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

// These mirror how native/compiler/css.c reads an @import.
const TRIVIA = /^(?:[ \t\n\f\r]|\/\*[\s\S]*?\*\/)*/;
const TARGET = /^(url\([ \t\n\f\r]*)?(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|(?!["'])((?:\\[\s\S]|[^ \t\n\f\r)\\])*))/i;
const UNSUPPORTED = /^(?:layer(?![\w\u0080-\uffff-])|supports\()/i;
const MAX_DEPTH = 128;

/** Where an @import stands: valid, valid but no longer after another @layer statement, or too late. */
const HEAD = 0, IMPORTS = 1, BODY = 2;

type Parse = (source: string) => CssParseResult;

const isImport = (rule: CssRule) => rule.type === 'at-rule' && rule.name.toLowerCase() === 'import';

function firstImport(rules: CssRule[]): CssRule | undefined {
  for (const rule of rules) {
    const found = isImport(rule) ? rule : firstImport(rule.rules);
    if (found) return found;
  }
}

/** Tells which at-rules have a block. Columns count UTF-8 bytes. */
function blockTest(text: string): (rule: CssRule) => boolean {
  const bytes = Buffer.from(text);
  const lines = [0];
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) lines.push(at + 1);
  return rule => rule.rules.length > 0 || bytes[lines[rule.endLine - 1] + rule.endColumn - 2] === 0x7d;
}

/** The phase after a top-level rule other than @import. */
function advance(phase: number, rule: CssRule, block: boolean): number {
  const name = rule.type === 'at-rule' && !block ? rule.name.toLowerCase() : '';
  if (name === 'charset') return phase;
  return name === 'layer' && phase === HEAD ? HEAD : BODY;
}

function parseImport(prelude: string): { target: string; condition: string } | undefined {
  const text = prelude.replace(TRIVIA, '');
  const match = TARGET.exec(text);
  if (!match) return;
  const [head, url, double, single, bare] = match;
  const target = double ?? single ?? bare;
  let rest = text.slice(head.length);
  if (url) {
    const close = /^[ \t\n\f\r]*\)/.exec(rest);
    if (!close) return;
    rest = rest.slice(close[0].length);
  } else if (bare !== undefined) return;
  return target ? { target, condition: rest.replace(TRIVIA, '') } : undefined;
}

/** Walks the import graph in bundling order and describes the first thing that cannot be inlined. */
function findCause(options: CssBundleOptions, parseCss: Parse): string | undefined {
  const slash = (name: string) => name.replaceAll('\\', '/');
  const cwd = slash(path.resolve(slash(options.cwd ?? '.')));
  const absolute = (name: string) => slash(path.resolve(cwd, slash(name)));
  // With vfiles the host file system stays untouched, as in the bundler itself.
  const files = options.vfiles && new Map(Object.entries(options.vfiles).map(([name, source]) => [absolute(name), source]));
  // File names and preludes come from stylesheets: JSON quoting escapes their control characters.
  const quote = (text: string) => JSON.stringify(text);
  // The phase of the bundle after a file without problems, by the state in which it was entered.
  const visited = new Map<string, number>();
  let output = HEAD;
  let repeated = false;
  let syntax: string | undefined;

  function visit(file: string, stack: string[], from: string, conditional: boolean): string | undefined {
    if (stack.includes(file)) {
      return 'circular @import (import cycle): ' + [...stack.slice(stack.indexOf(file)), file].map(quote).join(' -> ');
    }
    if (stack.length >= MAX_DEPTH) return `@import nesting is deeper than ${MAX_DEPTH} files at ${quote(file)}`;
    const key = `${output}${conditional}${file}`;
    const known = visited.get(key);
    if (known !== undefined) {
      repeated = true;
      output = known;
      return;
    }
    let source: string | Uint8Array | undefined;
    let code = 'ENOENT';
    try {
      source = files ? files.get(file) : fs.readFileSync(file, 'utf8');
    } catch (error) {
      code = String((error as NodeJS.ErrnoException).code);
    }
    if (source === undefined) {
      const problem = code === 'ENOENT' ? 'Unresolved CSS' : `Unreadable CSS (${code})`;
      return `${problem} ${from ? 'import' : 'entry'} ${quote(file)}${from}`;
    }
    const text = (typeof source === 'string' ? source : Buffer.from(source).toString('utf8')).replace(/^\uFEFF/, '');
    const { rules, diagnostics } = parseCss(text);
    const at = ({ line, column }: { line: number; column: number }) => `${quote(file)} line ${line} column ${column}`;
    if (diagnostics.length) syntax ??= `CSS syntax error in ${at(diagnostics[0])}: ${diagnostics[0].message}`;
    const hasBlock = blockTest(text);
    const misplaced = (rule: CssRule) =>
      `unsupported @import position (it must precede all rules except @charset and @layer statements) in ${at(rule)}`;
    let phase = HEAD;
    for (const rule of rules) {
      if (!isImport(rule)) {
        const nested = firstImport(rule.rules);
        if (nested) return misplaced(nested);
        const block = hasBlock(rule);
        phase = advance(phase, rule, block);
        output = conditional ? BODY : advance(output, rule, block);
        continue;
      }
      const where = at(rule);
      const statement = () => quote('@import ' + rule.prelude.slice(0, 80));
      const parsed = parseImport(rule.prelude);
      if (!parsed) return `unsupported @import syntax in ${where}: ${statement()}`;
      const bare = parsed.target.split(/[?#]/, 1)[0];
      const external = !bare || parsed.target.startsWith('/') || bare.includes(':');
      if (hasBlock(rule)) return `unsupported @import syntax (missing ";") in ${where}: ${statement()}`;
      if (external && (phase === BODY || output === BODY || conditional)) {
        return `unsupported external @import position (it must precede all style rules and cannot be inside a conditional @import) in ${where}`;
      }
      if (phase === BODY) return misplaced(rule);
      phase = IMPORTS;
      if (external) {
        output = IMPORTS;
        continue;
      }
      if (UNSUPPORTED.test(parsed.condition)) {
        return `unsupported @import condition (layer() and supports() cannot be bundled) in ${where}: ${statement()}`;
      }
      const next = absolute(path.posix.join(path.posix.dirname(file), bare));
      const wrapped = parsed.condition !== '';
      if (wrapped) output = BODY;
      const cause = visit(next, [...stack, file], ` imported from ${where}`, conditional || wrapped);
      if (cause) return cause;
    }
    visited.set(key, output);
  }

  for (const entry of options.entries) {
    const cause = visit(absolute(entry), [], '', false);
    if (cause) return cause;
  }
  return syntax ?? (repeated ? 'repeated @import statements exceed the size or nesting limit' : undefined);
}

/**
 * The native bundler reports every rejected graph with one message. Returns an error naming the
 * actual cause, or the original error when this walk cannot tell.
 */
function explainBundleError(error: unknown, options: CssBundleOptions, parseCss: Parse): unknown {
  const { message, code } = (error ?? {}) as { message?: unknown; code?: unknown };
  const rejected = typeof message === 'string' && message.startsWith('CSS bundle failed');
  const unread = typeof code === 'string' || (typeof message === 'string' && message.startsWith('Unresolved CSS import'));
  if (!rejected && !unread) return error;
  try {
    const cause = findCause(options, parseCss);
    if (!cause) return error;
    return Object.assign(new Error('CSS bundle failed: ' + cause, { cause: error }), typeof code === 'string' ? { code } : {});
  } catch {
    return error;
  }
}

module.exports = { explainBundleError };
