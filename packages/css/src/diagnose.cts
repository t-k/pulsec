'use strict';

import type { CssBundleOptions, CssParseResult, CssRule } from '../index.d.cts';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

// These mirror how native/compiler/css.c reads an @import.
const TRIVIA = /^(?:[ \t\n\f\r]|\/\*[\s\S]*?\*\/)*/;
const TARGET = /^(url\([ \t\n\f\r]*)?(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|(?!["'])((?:\\[\s\S]|[^ \t\n\f\r)\\])*))/i;
const UNSUPPORTED = /^(?:layer(?![\w\u0080-\uffff-])|supports\()/i;
const MAX_DEPTH = 128;

type Parse = (source: string) => CssParseResult;

function imports(rules: CssRule[]): CssRule[] {
  return rules.flatMap(rule => rule.type === 'at-rule' && rule.name.toLowerCase() === 'import' ? [rule] : imports(rule.rules));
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
function findCause(options: CssBundleOptions, parseCss: Parse): { cause?: string; external: boolean } {
  const slash = (name: string) => name.replaceAll('\\', '/');
  const cwd = slash(path.resolve(slash(options.cwd ?? '.')));
  const absolute = (name: string) => slash(path.resolve(cwd, slash(name)));
  // With vfiles the host file system stays untouched, as in the bundler itself.
  const files = options.vfiles && new Map(Object.entries(options.vfiles).map(([name, source]) => [absolute(name), source]));
  // File names and preludes come from stylesheets: JSON quoting escapes their control characters.
  const quote = (text: string) => JSON.stringify(text);
  let external = false;

  function visit(file: string, stack: string[], from: string): string | undefined {
    if (stack.includes(file)) {
      return 'circular @import (import cycle): ' + [...stack.slice(stack.indexOf(file)), file].map(quote).join(' -> ');
    }
    if (stack.length >= MAX_DEPTH) return `@import nesting is deeper than ${MAX_DEPTH} files at ${quote(file)}`;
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
    for (const rule of imports(parseCss(text).rules)) {
      const where = `${quote(file)} line ${rule.line} column ${rule.column}`;
      const statement = () => quote('@import ' + rule.prelude.slice(0, 80));
      const parsed = parseImport(rule.prelude);
      if (!parsed) return `unsupported @import syntax in ${where}: ${statement()}`;
      const bare = parsed.target.split(/[?#]/, 1)[0];
      if (!bare || parsed.target.startsWith('/') || bare.includes(':')) {
        external = true;
        continue;
      }
      if (UNSUPPORTED.test(parsed.condition)) {
        return `unsupported @import condition (layer() and supports() cannot be bundled) in ${where}: ${statement()}`;
      }
      const next = absolute(path.posix.join(path.posix.dirname(file), bare));
      const cause = visit(next, [...stack, file], ` imported from ${where}`);
      if (cause) return cause;
    }
  }

  for (const entry of options.entries) {
    const cause = visit(absolute(entry), [], '');
    if (cause) return { cause, external };
  }
  return { external };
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
    const found = findCause(options, parseCss);
    const cause = found.cause ?? (rejected && found.external
      ? 'unsupported external @import position (it must precede all style rules and cannot be inside a conditional @import)'
      : undefined);
    if (!cause) return error;
    return Object.assign(new Error('CSS bundle failed: ' + cause, { cause: error }), typeof code === 'string' ? { code } : {});
  } catch {
    return error;
  }
}

module.exports = { explainBundleError };
