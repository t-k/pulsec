/**
 * Metamorphic source transforms. Each keeps the meaning of the program (checked again by the oracle: a
 * transformed input that Node rejects or that changes Node's result is not used), except `evalIndirect`,
 * the control whose meaning may change.
 *
 *   escapeIdentifiers  spell one character of identifiers as \uXXXX or \u{X}
 *   unicodeSpace       replace ASCII spaces between tokens with harmless Unicode white space (U+1680, U+205F,
 *                      ...), optionally padded so the multi-byte sequence straddles a 16-byte boundary
 *   evalParen          eval(s) -> (eval)(s)  (still a direct eval)
 *   evalIndirect       eval(s) -> (0, eval)(s)  (control: an indirect eval, the meaning may change)
 */
import { createRequire } from 'node:module';
import { CANDIDATE_ROOT } from './engines.mjs';
import path from 'node:path';

let tsMod;
function ts() {
  tsMod ??= createRequire(path.join(CANDIDATE_ROOT, 'package.json'))('typescript');
  return tsMod;
}

export const UNICODE_SPACES = [' ', ' ', ' ', '﻿', ' ', ' ', ' ', ' ', '　'];
const NEVER_ESCAPE = new Set(['DEP']);

function parse(text, { module = true } = {}) {
  const T = ts();
  return T.createSourceFile(module ? 'x.mjs' : 'x.js', text, T.ScriptTarget.Latest, true, T.ScriptKind.JS);
}

function walk(node, fn) {
  fn(node);
  node.forEachChild((c) => walk(c, fn));
}

function applyEdits(text, edits) {
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

function escapeChar(ch, braced) {
  const cp = ch.codePointAt(0);
  return braced ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
}

/** Escape one character in each chosen identifier (probability p per identifier). */
export function escapeIdentifiers(text, rng, { p = 0.5, module = true } = {}) {
  const T = ts();
  const sf = parse(text, { module });
  const edits = [];
  walk(sf, (node) => {
    if (node.kind !== T.SyntaxKind.Identifier && node.kind !== T.SyntaxKind.PrivateIdentifier) return;
    const start = node.getStart(sf);
    const raw = text.slice(start, node.end);
    if (!/^#?[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw) || NEVER_ESCAPE.has(raw)) return;
    if (rng() >= p) return;
    const offset = raw.startsWith('#') ? 1 : 0;
    const i = offset + Math.floor(rng() * (raw.length - offset));
    const esc = escapeChar(raw[i], rng() < 0.4);
    edits.push({ start: start + i, end: start + i + 1, text: esc });
  });
  return applyEdits(text, edits);
}

/** Positions of ASCII spaces in trivia between tokens, outside comments. */
function triviaSpaces(text, { module = true } = {}) {
  const T = ts();
  const sf = parse(text, { module });
  const spaces = new Set();
  const visitToken = (tok) => {
    const full = tok.getFullStart();
    const start = tok.getStart(sf);
    if (start <= full) return;
    const comments = T.getLeadingCommentRanges(text, full) ?? [];
    for (let i = full; i < start; i++) {
      if (text[i] !== ' ') continue;
      if (comments.some((c) => i >= c.pos && i < c.end)) continue;
      spaces.add(i);
    }
  };
  const visit = (node) => {
    const kids = node.getChildren(sf);
    if (kids.length === 0) visitToken(node);
    else for (const k of kids) visit(k);
  };
  visit(sf);
  // Template and JSX text, and the end-of-file token are covered: they are leaves.
  return [...spaces].sort((a, b) => a - b);
}

/**
 * Replace spaces with Unicode white space. `straddle` pads the first replacement with ASCII spaces so that its
 * UTF-8 bytes cross a 16-byte boundary (SIMD scanners read 16/32/64 bytes at a time).
 */
export function unicodeSpace(text, rng, { p = 0.5, space, straddle = false, module = true } = {}) {
  const positions = triviaSpaces(text, { module });
  if (positions.length === 0) return text;
  const chosen = positions.filter(() => rng() < p);
  if (chosen.length === 0) chosen.push(positions[Math.floor(rng() * positions.length)]);
  const ch = space ?? UNICODE_SPACES[Math.floor(rng() * UNICODE_SPACES.length)];
  const edits = chosen.map((i) => ({ start: i, end: i + 1, text: ch }));
  if (straddle) {
    const first = Math.min(...chosen);
    const bytesBefore = Buffer.byteLength(text.slice(0, first));
    // Put the first byte of the character at offset 15 mod 16.
    const pad = (15 - (bytesBefore % 16) + 16) % 16;
    edits.find((e) => e.start === first).text = ' '.repeat(pad) + ch;
  }
  return applyEdits(text, edits);
}

function rewriteEvalCalls(text, replacement, { module = true } = {}) {
  const T = ts();
  const sf = parse(text, { module });
  const edits = [];
  walk(sf, (node) => {
    if (node.kind === T.SyntaxKind.CallExpression && node.expression.kind === T.SyntaxKind.Identifier
      && node.expression.text === 'eval' && !node.questionDotToken) {
      edits.push({ start: node.expression.getStart(sf), end: node.expression.end, text: replacement });
    }
  });
  return applyEdits(text, edits);
}

export const evalParen = (text, _rng, opts) => rewriteEvalCalls(text, '(eval)', opts);
export const evalIndirect = (text, _rng, opts) => rewriteEvalCalls(text, '(0, eval)', opts);

export const TRANSFORMS = Object.freeze({
  escapeIdentifiers: { fn: escapeIdentifiers, preserves: true },
  unicodeSpace: { fn: unicodeSpace, preserves: true },
  unicodeSpaceStraddle: { fn: (t, r, o) => unicodeSpace(t, r, { ...o, straddle: true }), preserves: true },
  evalParen: { fn: evalParen, preserves: true },
  evalIndirect: { fn: evalIndirect, preserves: false },
});
