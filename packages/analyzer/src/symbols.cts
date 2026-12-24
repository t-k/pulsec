'use strict';

import type * as AnalyzerTypes from '../index.js';

interface TextRange {
  start: number;
  end: number;
}

interface ScannedIdent {
  end: number;
  word: string;
  escaped: boolean;
}

interface ScopeEntry {
  id: number;
  names: Set<string>;
  typeNames: Set<string>;
  kind: 'root' | 'block' | 'param' | 'for' | 'arrowExpr';
  braceDepth: number;
  parenDepth: number;
  bracketDepth: number;
  headerParenDepth?: number;
  headerClosed?: boolean;
  bodyStarted?: boolean;
  pendingDoWhile?: boolean;
  bodyBraceDepth?: number;
  isExprBrace?: boolean;
  isFn?: boolean;
  isClassBody?: boolean;
  isNestedParamFnBody?: boolean;
  isTypeBrace?: boolean;
}

interface ScopeInput {
  names: Set<string>;
  typeNames?: Set<string>;
  kind: ScopeEntry['kind'];
  braceDepth: number;
  parenDepth: number;
  bracketDepth: number;
  headerParenDepth?: number;
  headerClosed?: boolean;
  bodyStarted?: boolean;
  pendingDoWhile?: boolean;
  bodyBraceDepth?: number;
  isExprBrace?: boolean;
  isFn?: boolean;
  isClassBody?: boolean;
  isNestedParamFnBody?: boolean;
  isTypeBrace?: boolean;
}

interface SavedFnParamState {
  fnParamDepth: number;
  fnParamBraceDepth: number;
  fnParamBracketDepth: number;
  fnParamAngleDepth: number;
  expectParamName: boolean;
  pendingFnBodyScope: boolean;
  pendingBlockNames: string[];
  pendingBlockTypeNames: string[];
}

interface RefScopeRecord {
  ids: number[];
  isTypePos: boolean;
}

function isIdentStart(cc: number): boolean {
  return (cc >= 65 && cc <= 90)
    || (cc >= 97 && cc <= 122)
    || cc === 95
    || cc === 36
    || cc >= 0x80;
}

function isIdentPart(cc: number): boolean {
  return isIdentStart(cc) || (cc >= 48 && cc <= 57);
}

function isHex(cc: number): boolean {
  return (cc >= 48 && cc <= 57) || (cc >= 65 && cc <= 70) || (cc >= 97 && cc <= 102);
}

function identEscapeEnd(code: string, pos: number, len: number): number {
  if (pos + 2 >= len || code.charCodeAt(pos) !== 92 || code.charCodeAt(pos + 1) !== 117) return 0;
  if (code.charCodeAt(pos + 2) === 123) {
    let p = pos + 3;
    let digits = 0;
    let val = 0;
    while (p < len && isHex(code.charCodeAt(p))) {
      const c = code.charCodeAt(p++);
      const d = c <= 57 ? c - 48 : (c <= 70 ? c - 55 : c - 87);
      val = val * 16 + d;
      if (val > 0x10ffff) return 0;
      digits++;
    }
    return digits > 0 && p < len && code.charCodeAt(p) === 125 ? p + 1 : 0;
  }
  if (pos + 6 > len) return 0;
  for (let k = 2; k < 6; k++) {
    if (!isHex(code.charCodeAt(pos + k))) return 0;
  }
  return pos + 6;
}

function scanJsIdent(code: string, pos: number, len: number): ScannedIdent | null {
  const esc0 = identEscapeEnd(code, pos, len);
  let i = 0;
  let hasEscape = false;
  if (esc0 > 0) {
    i = esc0;
    hasEscape = true;
  } else if (isIdentStart(code.charCodeAt(pos))) {
    i = pos + 1;
    // Consume surrogate pair if high surrogate
    const cc = code.charCodeAt(pos);
    if (cc >= 0xd800 && cc <= 0xdbff && i < len) {
      const lo = code.charCodeAt(i);
      if (lo >= 0xdc00 && lo <= 0xdfff) i++;
    }
  } else {
    return null;
  }
  while (i < len) {
    const cc = code.charCodeAt(i);
    if (isIdentPart(cc)) {
      i++;
      if (cc >= 0xd800 && cc <= 0xdbff && i < len) {
        const lo = code.charCodeAt(i);
        if (lo >= 0xdc00 && lo <= 0xdfff) i++;
      }
    } else {
      const esc = identEscapeEnd(code, i, len);
      if (esc > 0) {
        i = esc;
        hasEscape = true;
      } else {
        break;
      }
    }
  }
  const raw = code.slice(pos, i);
  if (!hasEscape) return { end: i, word: raw, escaped: false };
  let decoded = '';
  for (let k = 0; k < raw.length;) {
    if (raw.charCodeAt(k) === 92 && raw.charCodeAt(k + 1) === 117) {
      if (raw.charCodeAt(k + 2) === 123) {
        const close = raw.indexOf('}', k + 3);
        const cp = parseInt(raw.slice(k + 3, close), 16);
        decoded += String.fromCodePoint(cp);
        k = close + 1;
      } else {
        const cp = parseInt(raw.slice(k + 2, k + 6), 16);
        decoded += String.fromCharCode(cp);
        k += 6;
      }
    } else {
      decoded += raw[k++];
    }
  }
  return { end: i, word: decoded, escaped: true };
}

function isWs(cc: number, ch: string): boolean {
  return cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 11 || cc === 12
    || (cc >= 0x80 && /\s/.test(ch));
}

function skipTrivia(code: string, pos: number, len: number): number {
  let i = pos;
  while (i < len) {
    const cc = code.charCodeAt(i);
    if (isWs(cc, code[i])) { i++; continue; }
    if (cc === 47 && i + 1 < len) {
      const n = code.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        while (i + 1 < len && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
        i = i + 1 < len ? i + 2 : len;
        continue;
      }
    }
    break;
  }
  return i;
}

function skipBalancedSimple(code: string, pos: number, len: number, openCc: number, closeCc: number): number {
  let depth = 1;
  let i = pos + 1;
  while (i < len && depth > 0) {
    const cc = code.charCodeAt(i);
    if (cc === 39 || cc === 34 || cc === 96) {
      const q = cc;
      i++;
      while (i < len) {
        const c = code.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (q !== 96 && (c === 10 || c === 13)) break;
        i++;
        if (c === q) break;
      }
      continue;
    }
    if (cc === 47 && i + 1 < len) {
      const n = code.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        while (i + 1 < len && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
        i = i + 1 < len ? i + 2 : len;
        continue;
      }
    }
    if (cc === openCc) depth++;
    else if (cc === closeCc) depth--;
    i++;
  }
  return i;
}

// Collect bound identifier names from a parameter list or binding pattern without advancing the main scanner,
// so default value expressions inside the pattern are still scanned for outer symbol references!
function collectTypeParamNames(code: string, openAnglePos: number, len: number, outNames: string[]): number {
  let i = openAnglePos + 1;
  let angle = 1;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let expectName = true;
  while (i < len && angle > 0) {
    i = skipTrivia(code, i, len);
    if (i >= len) break;
    const cc = code.charCodeAt(i);
    if (cc === 61 && i + 1 < len && code.charCodeAt(i + 1) === 62) { i += 2; continue; }
    if (cc === 60) { angle++; i++; continue; }
    if (cc === 62) { angle--; i++; continue; }
    if (cc === 40) { paren++; i++; continue; }
    if (cc === 41) { if (paren > 0) paren--; i++; continue; }
    if (cc === 123) { brace++; i++; continue; }
    if (cc === 125) { if (brace > 0) brace--; i++; continue; }
    if (cc === 91) { bracket++; i++; continue; }
    if (cc === 93) { if (bracket > 0) bracket--; i++; continue; }
    if (cc === 39 || cc === 34 || cc === 96) {
      const q = cc;
      i++;
      while (i < len && code.charCodeAt(i) !== q) {
        if (code.charCodeAt(i) === 92) i += 2;
        else i++;
      }
      if (i < len) i++;
      continue;
    }
    if (angle === 1 && paren === 0 && brace === 0 && bracket === 0) {
      if (cc === 44) { expectName = true; i++; continue; }
      if (expectName && isIdentStart(cc)) {
        const id = scanJsIdent(code, i, len);
        if (id) {
          i = id.end;
          if (id.word === 'const' || id.word === 'in' || id.word === 'out') continue;
          outNames.push(id.word);
          expectName = false;
          continue;
        }
      }
    }
    i++;
  }
  return angle === 0 ? i : -1;
}

function collectPatternBindingsFromParen(code: string, openParenPos: number, len: number, outNames: string[]): number {
  const closePos = skipBalancedSimple(code, openParenPos, len, 40, 41);
  collectPatternNamesInSpan(code, openParenPos + 1, closePos - 1, outNames, false);
  return closePos;
}

function collectPatternNamesInSpan(code: string, start: number, end: number, outNames: string[], inObjPattern: boolean): void {
  let i = start;
  let expectBinding = true;
  let inObjTarget = false;
  while (i < end) {
    i = skipTrivia(code, i, end);
    if (i >= end) break;
    const cc = code.charCodeAt(i);
    if (cc === 44) { // ','
      expectBinding = true;
      inObjTarget = false;
      i++;
      continue;
    }
    if (cc === 46 && i + 2 < end && code.charCodeAt(i + 1) === 46 && code.charCodeAt(i + 2) === 46) {
      expectBinding = true;
      inObjTarget = true;
      i += 3;
      continue;
    }
    if (expectBinding) {
      if (cc === 123) { // '{'
        const close = skipBalancedSimple(code, i, end, 123, 125);
        collectPatternNamesInSpan(code, i + 1, close - 1, outNames, true);
        i = close;
        expectBinding = false;
        inObjTarget = false;
        continue;
      }
      if (inObjPattern && !inObjTarget && (cc === 39 || cc === 34 || cc === 91)) {
        if (cc === 91) i = skipBalancedSimple(code, i, end, 91, 93);
        else {
          const q = cc;
          i++;
          while (i < end) {
            const c = code.charCodeAt(i);
            if (c === 92) { i += 2; continue; }
            i++;
            if (c === q) break;
          }
        }
        i = skipTrivia(code, i, end);
        if (i < end && code.charCodeAt(i) === 58) {
          i++;
          expectBinding = true;
          inObjTarget = true;
        } else {
          expectBinding = false;
        }
        continue;
      }
      if (cc === 91) { // '['
        const close = skipBalancedSimple(code, i, end, 91, 93);
        collectPatternNamesInSpan(code, i + 1, close - 1, outNames, false);
        i = close;
        expectBinding = false;
        inObjTarget = false;
        continue;
      }
      const id = scanJsIdent(code, i, end);
      if (id) {
        if (!id.escaped && (id.word === 'public' || id.word === 'private' || id.word === 'protected' || id.word === 'readonly' || id.word === 'override')) {
          i = id.end;
          continue;
        }
        const nextPos = skipTrivia(code, id.end, end);
        if (inObjPattern && !inObjTarget && nextPos < end && code.charCodeAt(nextPos) === 58) {
          // `{ propKey: targetPattern }`
          i = nextPos + 1;
          expectBinding = true;
          inObjTarget = true;
          continue;
        }
        if (id.word !== 'this') outNames.push(id.word);
        i = id.end;
        expectBinding = false;
        inObjTarget = false;
        continue;
      }
    }
    // Skip type annotation `: Type` or default initializer `= Expr` up to top-level `,`
    if (cc === 40) { i = skipBalancedSimple(code, i, end, 40, 41); continue; }
    if (cc === 91) { i = skipBalancedSimple(code, i, end, 91, 93); continue; }
    if (cc === 123) { i = skipBalancedSimple(code, i, end, 123, 125); continue; }
    if (cc === 60) {
      // Potentially `<...>` inside type annotation
      const close = skipAngleIfBalanced(code, i, end);
      if (close > i) { i = close; continue; }
    }
    if (cc === 39 || cc === 34 || cc === 96) {
      const q = cc;
      i++;
      while (i < end) {
        const c = code.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        i++;
        if (c === q) break;
      }
      continue;
    }
    i++;
  }
}

function skipAngleIfBalanced(code: string, pos: number, end: number): number {
  let depth = 1;
  let i = pos + 1;
  while (i < end && depth > 0) {
    const cc = code.charCodeAt(i);
    if (cc === 60) depth++;
    else if (cc === 62) {
      if (i > pos + 1 && code.charCodeAt(i - 1) === 61) { i++; continue; } // `=>`
      depth--;
    } else if (cc === 59) return 0;
    i++;
  }
  return depth === 0 ? i : 0;
}

function isArrowAfterParen(code: string, openParenPos: number, len: number): number {
  const closePos = skipBalancedSimple(code, openParenPos, len, 40, 41);
  let p = skipTrivia(code, closePos, len);
  if (p + 1 < len && code.charCodeAt(p) === 61 && code.charCodeAt(p + 1) === 62) return closePos;
  if (p < len && code.charCodeAt(p) === 58) {
    // Possible TS return type `: RetType =>`
    p++;
    let nest = 0;
    let angle = 0;
    const limit = Math.min(len, p + 1024);
    while (p < limit) {
      const cc = code.charCodeAt(p);
      if (cc === 61 && p + 1 < limit && code.charCodeAt(p + 1) === 62) {
        if (nest === 0 && angle === 0) return closePos;
        p += 2;
        continue;
      }
      if (cc === 40 || cc === 91 || cc === 123) nest++;
      else if (cc === 41 || cc === 93 || cc === 125) {
        if (nest === 0) return 0;
        nest--;
      } else if (cc === 60) angle++;
      else if (cc === 62 && angle > 0) angle--;
      else if (cc === 59 || (cc === 44 && nest === 0 && angle === 0)) return 0;
      p++;
    }
  }
  return 0;
}

const REGEX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'else', 'do', 'typeof', 'void', 'delete',
  'new', 'in', 'of', 'instanceof', 'yield', 'await', 'extends',
]);

/** Whether the scanner can meet JSX in `file`. In the other TypeScript files `<` opens a type. */
function mayHoldJsx(file: string, code: string): boolean {
  return !/\.[cm]?ts$/i.test(file) && (code.includes('</') || code.includes('/>'));
}

/** An open bracket of the code, or an open JSX element. */
interface JsxFrame {
  /** `(`, `[`, `{` and `$` (a template substitution) hold code, and so does `x`, the braces of a JSX expression. */
  kind: '(' | '[' | '{' | '$' | 'x' | 'element';
  /** After the closing bracket: whether an expression starts there, so that `/` is a regex and `<` an element. */
  exprAfter: boolean;
  /** An element: its name, and whether the position is inside its opening tag, its children or its closing tag. */
  name: string;
  part: 'open' | 'children' | 'close';
}

/**
 * Rewrites every JSX element to an array of the expressions in it, without moving anything: `<Foo a={x}>don't {y}</Foo>`
 * becomes `[Foo,   (x)       (y)  Foo ]`. Texts, attribute names and intrinsic tags turn into spaces, so the scanner of
 * the references needs no rules for JSX and cannot take an apostrophe, `//` or `/` in a text for JavaScript.
 *
 * `certain` is false when the brackets, tags or literals do not add up, which means that the code was misread.
 */
function maskJsx(code: string, typescript: boolean): { code: string; certain: boolean } {
  const len = code.length;
  const out: string[] = [];
  let copied = 0; // `code` up to here is in `out`
  let certain = true;
  const put = (pos: number, text: string): void => {
    out.push(code.slice(copied, pos), text);
    copied = pos + text.length;
  };
  const blank = (from: number, to: number): void => {
    if (to > from) put(from, code.slice(from, to).replace(/[^\r\n\u2028\u2029]/g, ' '));
  };
  const lastClosingTag = new Map<string, number>();
  const isClosedLater = (name: string, pos: number): boolean => {
    let last = lastClosingTag.get(name);
    if (last === undefined) {
      last = -1;
      const tag = new RegExp(`<\\s*/\\s*${name.replace(/[$.]/g, '\\$&')}(?![\\w$.:-])`, 'g');
      for (let m = tag.exec(code); m; m = tag.exec(code)) last = m.index;
      lastClosingTag.set(name, last);
    }
    return last > pos;
  };
  // A tag name with its member, namespace or custom element parts, or '' for a fragment.
  const tagNameEnd = (pos: number): number => {
    let i = pos;
    while (i < len && (isIdentPart(code.charCodeAt(i)) || (i > pos && (code[i] === '.' || code[i] === '-' || code[i] === ':')))) i++;
    return i;
  };
  // Only a name that starts with no lower case letter, or has a member, refers to a binding.
  const putTagName = (from: number, to: number): void => {
    const name = code.slice(from, to);
    if (/[-:]/.test(name) || (/^[a-z]/.test(name) && !name.includes('.'))) blank(from, to);
  };

  const stack: JsxFrame[] = [];
  let exprStart = true;
  let word = ''; // the keyword or name before the position, '' after anything else
  let afterDot = false;

  const isElementStart = (pos: number): boolean => {
    const nameStart = skipTrivia(code, pos + 1, len);
    if (code[nameStart] === '>') return isClosedLater('', pos);
    if (nameStart >= len || !isIdentStart(code.charCodeAt(nameStart))) return false;
    const nameEnd = tagNameEnd(nameStart);
    const next = skipTrivia(code, nameEnd, len);
    if (typescript) {
      // `<T,>() => 0`, `<T extends U>() => 0` and `<const T,>() => 0` are generic functions.
      if (code[next] === ',' || code[next] === '=') return false;
      const nextId = isIdentStart(code.charCodeAt(next)) ? scanJsIdent(code, next, len) : null;
      if (nextId && code.slice(nameStart, nameEnd) === 'const') return false;
      if (nextId?.word === 'extends') {
        const after = code[skipTrivia(code, nextId.end, len)];
        if (after !== '=' && after !== '>' && after !== '/') return false;
      }
    }
    // `<T>(x: T) => T` is a function type.
    return code[next] !== '>' || isClosedLater(code.slice(nameStart, nameEnd), pos);
  };
  const open = (kind: JsxFrame['kind'], exprAfter: boolean): void => {
    stack.push({ kind, exprAfter, name: '', part: 'open' });
    exprStart = true;
    word = '';
  };
  const openElement = (pos: number): number => {
    put(pos, '[');
    const nameStart = skipTrivia(code, pos + 1, len);
    blank(pos + 1, nameStart);
    const nameEnd = tagNameEnd(nameStart);
    putTagName(nameStart, nameEnd);
    stack.push({ kind: 'element', exprAfter: false, name: code.slice(nameStart, nameEnd), part: 'open' });
    return nameEnd;
  };
  const closeElement = (pos: number): void => {
    put(pos, ']');
    stack.pop();
    exprStart = false;
    word = '';
  };
  // From a position inside a template literal to the end of the literal or into its next substitution.
  const template = (pos: number): number => {
    let i = pos;
    while (i < len) {
      if (code[i] === '\\') { i += 2; continue; }
      if (code[i] === '`') {
        exprStart = false;
        word = '';
        return i + 1;
      }
      if (code[i] === '$' && code[i + 1] === '{') {
        open('$', false);
        return i + 2;
      }
      i++;
    }
    certain = false;
    return len;
  };

  let i = 0;
  while (i < len) {
    const top = stack[stack.length - 1];
    const ch = code[i];

    if (top?.kind === 'element') {
      if (top.part === 'children') {
        let end = i;
        while (end < len && code[end] !== '<' && code[end] !== '{') end++;
        blank(i, end);
        i = end;
        if (i >= len) break;
        if (code[i] === '{') {
          put(i++, '(');
          open('x', false);
          continue;
        }
        const next = skipTrivia(code, i + 1, len);
        if (code[next] !== '/') {
          i = openElement(i);
          continue;
        }
        const nameStart = skipTrivia(code, next + 1, len);
        const nameEnd = tagNameEnd(nameStart);
        if (code.slice(nameStart, nameEnd) !== top.name) certain = false;
        blank(i, nameStart);
        putTagName(nameStart, nameEnd);
        top.part = 'close';
        i = nameEnd;
        continue;
      }
      const next = skipTrivia(code, i, len);
      if (next > i) {
        // The comma ends the tag name: `Foo (x)` would be a call.
        put(i, ',');
        blank(i + 1, next);
        i = next;
        continue;
      }
      if (top.part === 'close') {
        if (ch !== '>') { certain = false; blank(i, ++i); continue; }
        closeElement(i++);
        continue;
      }
      if (ch === '>') {
        put(i++, ',');
        top.part = 'children';
      } else if (ch === '/') {
        put(i, ',');
        const end = skipTrivia(code, i + 1, len);
        blank(i + 1, end);
        i = end;
        if (code[i] === '>') closeElement(i++);
        else certain = false;
      } else if (ch === '{') {
        put(i++, '(');
        open('x', false);
      } else if (ch === '"' || ch === "'") {
        // No escapes, and line breaks are part of the value.
        const end = code.indexOf(ch, i + 1);
        if (end < 0) { certain = false; blank(i, len); i = len; break; }
        blank(i, end + 1);
        i = end + 1;
      } else if (ch === '<') {
        const attribute = code[skipBackSpace(code, i)] === '=';
        const end = attribute ? 0 : skipAngleIfBalanced(code, i, len);
        if (attribute) {
          i = openElement(i);
        } else if (end > i) {
          // The type arguments of a component stay, for their references.
          put(i, ',');
          put(end - 1, ' ');
          i = end;
        } else {
          certain = false;
          blank(i, ++i);
        }
      } else {
        // An attribute name or `=`.
        const end = Math.max(i + 1, tagNameEnd(i));
        blank(i, end);
        i = end;
      }
      continue;
    }

    const cc = code.charCodeAt(i);
    const trivia = skipTrivia(code, i, len);
    if (trivia > i) { i = trivia; continue; }
    const dotted = afterDot;
    afterDot = false;
    if (isIdentStart(cc) || cc === 92) {
      const id = scanJsIdent(code, i, len);
      if (!id) { certain = false; i++; continue; }
      i = id.end;
      word = dotted || id.escaped ? '' : id.word;
      exprStart = REGEX_KEYWORDS.has(word) || word === 'default';
      continue;
    }
    if (cc >= 48 && cc <= 57) {
      while (i < len && (isIdentPart(code.charCodeAt(i)) || code[i] === '.')) i++;
      exprStart = false;
      word = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      i++;
      while (i < len && code[i] !== ch) {
        if (code[i] === '\\') i += code[i + 1] === '\r' && code[i + 2] === '\n' ? 3 : 2;
        else if (code[i] === '\n' || code[i] === '\r') { certain = false; break; }
        else i++;
      }
      i++;
      exprStart = false;
      word = '';
      continue;
    }
    if (ch === '`') { i = template(i + 1); continue; }
    if (ch === '/' && exprStart) {
      let inClass = false;
      for (i++; i < len; i++) {
        const c = code[i];
        if (c === '\\') { i++; continue; }
        if (c === '\n' || c === '\r') { certain = false; break; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i++; break; }
      }
      exprStart = false; // the flags are read as a name
      word = '';
      continue;
    }
    if (ch === '<' && exprStart && isElementStart(i)) {
      i = openElement(i);
      continue;
    }
    if (ch === '(') {
      open('(', word === 'if' || word === 'while' || word === 'for' || word === 'with' || word === 'await');
    } else if (ch === '[') {
      open('[', false);
    } else if (ch === '{') {
      // An object literal follows an operator or an opening bracket. Any other brace holds statements.
      const before = code[skipBackTrivia(code, i)] ?? '';
      const arrow = before === '>' && code[skipBackTrivia(code, i) - 1] === '=';
      open('{', !exprStart || arrow || before === '' || before === ';' || before === '{' || before === '}' || before === ')');
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const opener = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      const matches = top && (top.kind === opener || (ch === '}' && (top.kind === '$' || top.kind === 'x')));
      if (!matches) {
        certain = false;
      } else {
        stack.pop();
        exprStart = top.exprAfter;
        word = '';
        if (top.kind === 'x') put(i, ')');
        if (top.kind === '$') { i = template(i + 1); continue; }
      }
    } else if ((ch === '+' || ch === '-') && code[i + 1] === ch) {
      i += 2; // before or after its operand, what can follow stays the same
      word = '';
      continue;
    } else if (ch === '!' && !exprStart && code[i + 1] !== '=') {
      // The non-null assertion of an operand.
    } else {
      afterDot = ch === '.' && code[i + 1] !== '.' && code[i - 1] !== '.';
      exprStart = ch !== '.' || !afterDot;
      word = '';
    }
    i++;
  }
  if (stack.length > 0) certain = false;
  if (out.length === 0) return { code, certain };
  out.push(code.slice(copied));
  return { code: out.join(''), certain };
}

/** The position of the last character before `pos` that is no white space, or -1. */
function skipBackSpace(code: string, pos: number): number {
  let i = pos - 1;
  while (i >= 0 && isWs(code.charCodeAt(i), code[i])) i--;
  return i;
}

/** Like `skipBackSpace`, also over block comments. */
function skipBackTrivia(code: string, pos: number): number {
  let i = skipBackSpace(code, pos);
  while (i > 0 && code[i] === '/' && code[i - 1] === '*') {
    const start = code.lastIndexOf('/*', i - 2);
    if (start < 0) break;
    i = skipBackSpace(code, start);
  }
  return i;
}

function inRanges(pos: number, ranges: TextRange[]): boolean {
  for (let i = 0; i < ranges.length; i++) {
    if (pos >= ranges[i].start && pos < ranges[i].end) return true;
  }
  return false;
}

function buildUtf16ToByteMap(code: string): Uint32Array {
  const map = new Uint32Array(code.length + 1);
  let b = 0;
  for (let i = 0; i < code.length; i++) {
    map[i] = b;
    const cc = code.charCodeAt(i);
    if (cc < 0x80) {
      b += 1;
    } else if (cc < 0x800) {
      b += 2;
    } else if (cc >= 0xd800 && cc <= 0xdbff && i + 1 < code.length) {
      const next = code.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        map[i + 1] = b;
        b += 4;
        i++;
        continue;
      }
      b += 3;
    } else {
      b += 3;
    }
  }
  map[code.length] = b;
  return map;
}

/**
 * Analyze symbol-level references for all imported bindings in a single module.
 * Distinguishes used vs unused imported bindings, tracks reference offsets and kinds
 * (`call` | `member` | `reexport` | `value` | `type`), and respects block-level,
 * parameter-level (including arrow & destructuring parameters), `catch`, and named
 * function/class expression shadowing, as well as regex literals and `\uXXXX` escapes.
 *
 * Offsets match the input representation: UTF-16 code units for string inputs,
 * UTF-8 byte offsets for Uint8Array/Buffer inputs.
 */
function analyzeModuleSymbolUsage(
  file: string,
  source: string | Uint8Array,
  analysis: AnalyzerTypes.ModuleAnalysis
): AnalyzerTypes.ModuleSymbolUsage {
  const isBinary = typeof source !== 'string';
  const buf: Buffer | null = isBinary ? Buffer.from(source.buffer, source.byteOffset, source.byteLength) : null;
  const text = isBinary ? buf!.toString('utf8') : source;
  const utf16ToByte = (isBinary && buf!.length !== text.length) ? buildUtf16ToByteMap(text) : null;
  const toOffset = utf16ToByte ? ((idx: number): number => utf16ToByte[idx]) : ((idx: number): number => idx);

  const importRanges: TextRange[] = [];
  const reexportRanges: TextRange[] = [];
  const exportNamedRanges: TextRange[] = [];
  const bindingList: AnalyzerTypes.SymbolBindingUsage[] = [];
  const bindingsByLocal = new Map<string, AnalyzerTypes.SymbolBindingUsage>();

  for (let i = 0; i < analysis.imports.length; i++) {
    const imp = analysis.imports[i];
    importRanges.push({ start: imp.start, end: imp.end });
    if (!Array.isArray(imp.bindings) || imp.bindings.length === 0) continue;
    for (let b = 0; b < imp.bindings.length; b++) {
      const bind = imp.bindings[b];
      if (!bind.local) continue;
      const entry: AnalyzerTypes.SymbolBindingUsage = {
        id: `${file}#import:${i}:${b}:${bind.local}`,
        file,
        local: bind.local,
        imported: bind.kind === 'default' ? 'default' : (bind.kind === 'namespace' ? '*' : bind.imported),
        specifier: imp.specifier,
        kind: bind.kind,
        isType: Boolean(imp.kind === 'type' || bind.isType),
        importStart: imp.start,
        importEnd: imp.end,
        used: false,
        references: [],
      };
      bindingList.push(entry);
      bindingsByLocal.set(bind.local, entry);
    }
  }

  if (bindingList.length === 0) {
    return { file, bindings: [], unusedImports: [] };
  }

  const masked = mayHoldJsx(file, text) ? maskJsx(text, /\.tsx$/i.test(file)) : { code: text, certain: true };
  const code = masked.code;
  // Set when a literal did not end where it has to: from there on the scanner may have taken code for text.
  let uncertain = !masked.certain;

  if (Array.isArray(analysis.reexports)) {
    for (let i = 0; i < analysis.reexports.length; i++) {
      const re = analysis.reexports[i];
      reexportRanges.push({ start: re.start, end: re.end });
    }
  }

  for (let i = 0; i < analysis.exports.length; i++) {
    const exp = analysis.exports[i];
    if (exp.declaration === 'named' || exp.declaration === 'default') {
      exportNamedRanges.push({ start: exp.start, end: exp.end });
    }
  }

  // Block/arrow shadowing stack: each entry is { id, names: Set<string>, kind: 'block' | 'arrowExpr', braceDepth, parenDepth, bracketDepth }
  let nextScopeId = 0;
  const scopeStack: ScopeEntry[] = [{ id: 0, names: new Set(), typeNames: new Set(), kind: 'root', braceDepth: 0, parenDepth: 0, bracketDepth: 0 }];
  const pushScope = (entry: ScopeInput): void => {
    scopeStack.push({
      ...entry,
      id: ++nextScopeId,
      typeNames: entry.typeNames ?? new Set(),
    });
  };
  const bindingRefScopes = new Map<AnalyzerTypes.SymbolBindingUsage, RefScopeRecord[]>();
  let pendingBlockNames: string[] = [];
  let pendingBlockTypeNames: string[] = [];
  let typeStmtTypeParams: Set<string> | null = null;
  let activeTypeParamList: Set<string> | null = null;
  let activeTypeParamAngleDepth = 0;
  let expectingTypeParams = false;
  const tmplBraceStack: number[] = [];
  const ctrlParenStack: number[] = [];
  const fnParamStack: SavedFnParamState[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prevNonWs = '';
  let prevWord = '';
  let canStartRegex = true;
  let stmtStart = true;
  let expectingDeclKind = ''; // '' | 'var' | 'lex' | 'fn' | 'class' | 'type' | 'expr' | 'catch'
  let expectingFnParams = false;
  let inFnParamList = false;
  let fnParamDepth = 0;
  let fnParamBraceDepth = 0;
  let fnParamBracketDepth = 0;
  let fnParamAngleDepth = 0;
  let expectParamName = false;
  let inTypeStmt = false;
  let typeStmtBraceDepth = 0;
  let typeStmtBracketDepth = 0;
  let typeStmtParenDepth = 0;
  let inInterfaceStmt = false;
  let justDeclaredVar = false;
  let inVarTypeAnnot = false;
  let varTypeAnnotBraceDepth = 0;
  let pendingArrowNames: string[] | null = null;
  let pendingExprFnOrClass = false;
  let pendingFnBodyScope = false;
  let pendingClassBody = false;
  let inClassFieldInit = false;
  let prevClosedNonCtrlParen = false;
  let prevClosedFnParamParen = false;
  let prevClosedCtrlParen = false;
  let prevClosedDoWhileParen = false;
  let pendingDoWhileParen = false;
  let prevWasFor = false;
  let prevWasStmtStartIdent = false;
  let prevWasMemberName = false;

  const retroShadowBinding = (name: string, targetScopeId: number, shadowValue: boolean, shadowType: boolean): void => {
    const binding = bindingsByLocal.get(name);
    if (!binding || binding.references.length === 0) return;
    const refScopes = bindingRefScopes.get(binding);
    if (!refScopes || refScopes.length !== binding.references.length) return;
    let writeIdx = 0;
    for (let r = 0; r < binding.references.length; r++) {
      const ref = binding.references[r];
      const rs = refScopes[r];
      const shadowedByDecl = rs.ids.includes(targetScopeId) && (rs.isTypePos ? shadowType : shadowValue);
      if (shadowedByDecl) continue;
      if (writeIdx !== r) {
        binding.references[writeIdx] = ref;
        refScopes[writeIdx] = rs;
      }
      writeIdx++;
    }
    if (writeIdx !== binding.references.length) {
      binding.references.length = writeIdx;
      refScopes.length = writeIdx;
      binding.used = writeIdx > 0;
    }
  };

  const addDeclaredName = (name: string, declKind: string): void => {
    if (scopeStack.length <= 1) return;
    if (declKind === 'type') {
      const top = scopeStack[scopeStack.length - 1];
      top.typeNames.add(name);
      retroShadowBinding(name, top.id, false, true);
      return;
    }
    const isClass = declKind === 'class';
    if (declKind === 'var') {
      for (let s = scopeStack.length - 1; s >= 1; s--) {
        if (scopeStack[s].isFn) {
          scopeStack[s].names.add(name);
          retroShadowBinding(name, scopeStack[s].id, true, false);
          return;
        }
      }
      const top = scopeStack[scopeStack.length - 1];
      top.names.add(name);
      retroShadowBinding(name, top.id, true, false);
      return;
    }
    const top = scopeStack[scopeStack.length - 1];
    top.names.add(name);
    if (isClass) top.typeNames.add(name);
    retroShadowBinding(name, top.id, true, isClass);
  };

  const popExpiredForScopes = (onStmtEnd: boolean): void => {
    while (scopeStack.length > 1) {
      const top = scopeStack[scopeStack.length - 1];
      if (top.kind !== 'for') break;
      if (braceDepth < top.braceDepth || parenDepth < top.parenDepth || bracketDepth < top.bracketDepth) {
        scopeStack.pop();
        continue;
      }
      if (top.headerClosed && (top.bodyBraceDepth ?? -1) < 0 && onStmtEnd &&
          braceDepth === top.braceDepth && parenDepth === top.parenDepth && bracketDepth === top.bracketDepth) {
        scopeStack.pop();
        continue;
      }
      break;
    }
  };

  const popExpiredArrowScopes = (onComma: boolean): void => {
    while (scopeStack.length > 1) {
      const top = scopeStack[scopeStack.length - 1];
      if (top.kind !== 'arrowExpr') break;
      if (braceDepth < top.braceDepth || parenDepth < top.parenDepth || bracketDepth < top.bracketDepth) {
        scopeStack.pop();
        continue;
      }
      if (onComma && braceDepth === top.braceDepth && parenDepth === top.parenDepth && bracketDepth === top.bracketDepth) {
        scopeStack.pop();
        continue;
      }
      break;
    }
  };

  const maybePopAsiScope = (fromPos: number): void => {
    const top = scopeStack[scopeStack.length - 1];
    if (!top) return;
    const isArrow = top.kind === 'arrowExpr';
    const isForSingle = top.kind === 'for' && top.headerClosed && (top.bodyBraceDepth ?? -1) < 0 && top.bodyStarted;
    if (!isArrow && !isForSingle) return;
    if (braceDepth !== top.braceDepth || parenDepth !== top.parenDepth || bracketDepth !== top.bracketDepth) return;
    if (canStartRegex && !(isForSingle && prevClosedDoWhileParen)) return;
    if (prevWord === 'typeof' || prevWord === 'void' || prevWord === 'delete' || prevWord === 'new' ||
        prevWord === 'await' || prevWord === 'yield' || prevWord === 'in' || prevWord === 'instanceof' ||
        prevWord === 'as' || prevWord === 'satisfies' || prevWord === 'extends') {
      return;
    }
    const nx = skipTrivia(code, fromPos, len);
    if (nx >= len) {
      if (isArrow) popExpiredArrowScopes(true);
      else popExpiredForScopes(true);
      return;
    }
    const nc = code.charCodeAt(nx);
    const nc1 = nx + 1 < len ? code.charCodeAt(nx + 1) : 0;
    const isPostfixUpdate = prevNonWs === '++' || prevNonWs === '--';
    const isPunctCont = nc === 46 || (!isPostfixUpdate && (nc === 40 || nc === 91 || nc === 96)) || nc === 63 || nc === 58 || nc === 44 ||
                        nc === 42 || nc === 47 || nc === 37 || nc === 38 || nc === 124 || nc === 94 ||
                        nc === 60 || nc === 62 || nc === 61 ||
                        (nc === 33 && nc1 === 61) ||
                        (nc === 43 && nc1 !== 43) ||
                        (nc === 45 && nc1 !== 45);
    if (isPunctCont) return;
    if (isIdentStart(nc)) {
      const nextId = scanJsIdent(code, nx, len);
      if (nextId && !nextId.escaped &&
          (nextId.word === 'in' || nextId.word === 'instanceof' || nextId.word === 'as' || nextId.word === 'satisfies' ||
           (isForSingle && (nextId.word === 'else' || nextId.word === 'catch' || nextId.word === 'finally' ||
                            (nextId.word === 'while' && top.pendingDoWhile))))) {
        return;
      }
    }
    if (isArrow) popExpiredArrowScopes(true);
    else popExpiredForScopes(true);
  };

  const isShadowed = (name: string, isTypeRef: boolean): boolean => {
    if (isTypeRef && ((typeStmtTypeParams && typeStmtTypeParams.has(name)) ||
                      (activeTypeParamList && activeTypeParamList.has(name)) ||
                      (pendingBlockTypeNames.length > 0 && pendingBlockTypeNames.includes(name)))) {
      return true;
    }
    for (let s = scopeStack.length - 1; s >= 1; s--) {
      if (isTypeRef ? scopeStack[s].typeNames.has(name) : scopeStack[s].names.has(name)) return true;
    }
    return false;
  };

  const len = code.length;
  let i = 0;
  while (i < len) {
    const cc = code.charCodeAt(i);

    if (isWs(cc, code[i])) {
      if (cc === 10 || cc === 13 || cc === 0x2028 || cc === 0x2029) {
        if (inTypeStmt && !inInterfaceStmt && braceDepth === typeStmtBraceDepth &&
            bracketDepth === typeStmtBracketDepth && parenDepth === typeStmtParenDepth &&
            (prevNonWs === 'id' || prevNonWs === '}' || prevNonWs === ']' || prevNonWs === ')' ||
             prevNonWs === 'str' || prevNonWs === '`' || prevNonWs === 'num')) {
          const nextNt = skipTrivia(code, i + 1, len);
          const nextNtCh = nextNt < len ? code[nextNt] : '';
          let nextNtWord = '';
          if (nextNt < len && isIdentStart(code.charCodeAt(nextNt))) {
            const nid = scanJsIdent(code, nextNt, len);
            if (nid && !nid.escaped) nextNtWord = nid.word;
          }
          if (nextNtCh !== '|' && nextNtCh !== '&' && nextNtCh !== '?' && nextNtCh !== ':' && nextNtCh !== '.' && nextNtWord !== 'extends') {
            inTypeStmt = false;
            typeStmtTypeParams = null;
          }
        }
        const topNl = scopeStack[scopeStack.length - 1];
        if (topNl && topNl.isClassBody && braceDepth === topNl.braceDepth && parenDepth === topNl.parenDepth && bracketDepth === topNl.bracketDepth) {
          const nextNt = skipTrivia(code, i + 1, len);
          const nextNtCh = nextNt < len ? code[nextNt] : '';
          const prevContinuesExpr = prevNonWs === '=' || prevNonWs === '?' || prevNonWs === ':' || prevNonWs === ',' || prevNonWs === '(' || prevNonWs === '[' || prevNonWs === '<' || prevNonWs === '|' || prevNonWs === '&' || prevNonWs === '+' || prevNonWs === '-' || prevNonWs === '*' || prevNonWs === '/' || prevNonWs === '%' || prevNonWs === '^' || prevNonWs === '!' || prevNonWs === '~' || prevNonWs === '=>';
          if (!prevContinuesExpr && nextNtCh !== ':' && nextNtCh !== '?' && nextNtCh !== '&' && nextNtCh !== '|' && nextNtCh !== '.') {
            inClassFieldInit = false;
            if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth && prevNonWs !== ':') {
              inVarTypeAnnot = false;
            }
          }
        }
        maybePopAsiScope(i + 1);
      }
      i++;
      continue;
    }

    // Comments or regex literal
    if (cc === 47) {
      if (i + 1 < len) {
        const next = code.charCodeAt(i + 1);
        if (next === 47) {
          i += 2;
          while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13 &&
                 code.charCodeAt(i) !== 0x2028 && code.charCodeAt(i) !== 0x2029) i++;
          continue;
        }
        if (next === 42) {
          i += 2;
          let hadNl = false;
          while (i + 1 < len && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) {
            const bc = code.charCodeAt(i);
            if (bc === 10 || bc === 13 || bc === 0x2028 || bc === 0x2029) hadNl = true;
            i++;
          }
          i = i + 1 < len ? i + 2 : len;
          if (hadNl) maybePopAsiScope(i);
          continue;
        }
      }
    }

    if (scopeStack.length > 1 && cc !== 123) {
      const ftop = scopeStack[scopeStack.length - 1];
      if (ftop.kind === 'for' && ftop.headerClosed && (ftop.bodyBraceDepth ?? -1) < 0 && !ftop.bodyStarted) {
        ftop.bodyStarted = true;
      }
    }

    if (cc === 47) {
      if (canStartRegex) {
        i++;
        let inCharClass = false;
        while (i < len) {
          const rc = code.charCodeAt(i++);
          if (rc === 92) {
            if (i < len) i++;
            continue;
          }
          if (rc === 91) { inCharClass = true; continue; }
          if (rc === 93) { inCharClass = false; continue; }
          if (rc === 47 && !inCharClass) {
            while (i < len && isIdentPart(code.charCodeAt(i))) i++;
            break;
          }
          if (rc === 10 || rc === 13) { uncertain = true; break; }
        }
        prevNonWs = 're';
        prevWord = '';
        canStartRegex = false;
        stmtStart = false;
        continue;
      }
    }

    // String literals
    if (cc === 39 || cc === 34) {
      const quote = cc;
      i++;
      while (i < len) {
        const c = code.charCodeAt(i);
        if (c === 92) { i += code.charCodeAt(i + 1) === 13 && code.charCodeAt(i + 2) === 10 ? 3 : 2; continue; }
        if (c === 10 || c === 13) { uncertain = true; break; } // no string goes on after a line break
        i++;
        if (c === quote) break;
      }
      prevNonWs = 'str';
      prevWord = '';
      canStartRegex = false;
      stmtStart = false;
      expectingDeclKind = '';
      continue;
    }

    // Template literals (skip static chunks, scan inside `${ ... }`)
    if (cc === 96) {
      i++;
      canStartRegex = false;
      while (i < len) {
        const c = code.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (c === 96) { i++; break; }
        if (c === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) {
          i += 2;
          tmplBraceStack.push(braceDepth);
          if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth && !inFnParamList && prevClosedNonCtrlParen) {
        inVarTypeAnnot = false;
      }
      braceDepth++;
          pushScope({ names: new Set(), kind: 'block', braceDepth, parenDepth, bracketDepth });
          canStartRegex = true;
          break;
        }
        i++;
      }
      prevNonWs = '`';
      prevWord = '';
      stmtStart = false;
      expectingDeclKind = '';
      continue;
    }

    if (cc === 40) { // '('
      const isForHeader = prevWord === 'for' || (prevWord === 'await' && prevWasFor);
      const isCtrlParen = prevWord === 'if' || prevWord === 'while' || prevWord === 'for' || prevWord === 'with' || prevWord === 'switch' || isForHeader;
      ctrlParenStack.push(pendingDoWhileParen && prevWord === 'while' ? 2 : (isCtrlParen ? 1 : 0));
      pendingDoWhileParen = false;
      parenDepth++;
      if (isForHeader) {
        pushScope({
          names: new Set(),
          kind: 'for',
          braceDepth,
          parenDepth: parenDepth - 1,
          bracketDepth,
          headerParenDepth: parenDepth,
          headerClosed: false,
          bodyStarted: false,
          pendingDoWhile: false,
          bodyBraceDepth: -1,
        });
      }
      if (expectingDeclKind === 'catch') {
        expectingDeclKind = '';
        const names: string[] = [];
        collectPatternBindingsFromParen(code, i, len, names);
        for (let p = 0; p < names.length; p++) pendingBlockNames.push(names[p]);
        if (names.length > 0 || pendingBlockTypeNames.length > 0) {
          pushScope({ names: new Set(names), typeNames: new Set(pendingBlockTypeNames), kind: 'param', braceDepth, parenDepth, bracketDepth });
        }
      } else if ((expectingFnParams || (!inFnParamList && prevNonWs === 'id' && prevWasMemberName &&
                  scopeStack.length > 1 && scopeStack[scopeStack.length - 1].isClassBody &&
                  braceDepth === scopeStack[scopeStack.length - 1].braceDepth &&
                  parenDepth - 1 === scopeStack[scopeStack.length - 1].parenDepth &&
                  bracketDepth === scopeStack[scopeStack.length - 1].bracketDepth)) && activeTypeParamAngleDepth === 0) {
        expectingFnParams = false;
        if (inFnParamList) {
          fnParamStack.push({
            fnParamDepth, fnParamBraceDepth, fnParamBracketDepth, fnParamAngleDepth,
            expectParamName, pendingFnBodyScope, pendingBlockNames, pendingBlockTypeNames,
          });
          pendingBlockNames = [];
          pendingBlockTypeNames = [];
        }
        pendingFnBodyScope = true;
        inFnParamList = true;
        fnParamDepth = 1;
        fnParamBraceDepth = 0;
        fnParamBracketDepth = 0;
        fnParamAngleDepth = 0;
        expectParamName = true;
        const names: string[] = [];
        collectPatternBindingsFromParen(code, i, len, names);
        for (let p = 0; p < names.length; p++) pendingBlockNames.push(names[p]);
        if (names.length > 0 || pendingBlockTypeNames.length > 0) {
          pushScope({ names: new Set(names), typeNames: new Set(pendingBlockTypeNames), kind: 'param', braceDepth, parenDepth, bracketDepth });
        }
      } else if (inFnParamList) {
        fnParamDepth++;
      } else if (activeTypeParamAngleDepth === 0 && isArrowAfterParen(code, i, len) > 0) {
        inFnParamList = true;
        fnParamDepth = 1;
        fnParamBraceDepth = 0;
        fnParamBracketDepth = 0;
        fnParamAngleDepth = 0;
        expectParamName = true;
        const names: string[] = [];
        collectPatternBindingsFromParen(code, i, len, names);
        pendingArrowNames = names;
        if (names.length > 0 || pendingBlockTypeNames.length > 0) {
          pushScope({ names: new Set(names), typeNames: new Set(pendingBlockTypeNames), kind: 'param', braceDepth, parenDepth, bracketDepth });
        }
      }
      prevNonWs = '(';
      prevWord = '';
      canStartRegex = true;
      stmtStart = false;
      expectingDeclKind = '';
      expectingTypeParams = false;
      i++;
      continue;
    }

    if (cc === 41) { // ')'
      const closedCtrlKind = ctrlParenStack.length > 0 ? ctrlParenStack.pop() : 0;
      const closedCtrl = closedCtrlKind !== 0;
      const closedDoWhile = closedCtrlKind === 2;
      if (parenDepth > 0) parenDepth--;
      while (scopeStack.length > 1 && scopeStack[scopeStack.length - 1].kind === 'param' &&
             parenDepth < scopeStack[scopeStack.length - 1].parenDepth) {
        scopeStack.pop();
      }
      if (scopeStack.length > 1) {
        const top = scopeStack[scopeStack.length - 1];
        if (top.kind === 'for' && !top.headerClosed && parenDepth < (top.headerParenDepth ?? 0)) {
          top.headerClosed = true;
        }
      }
      popExpiredArrowScopes(false);
      let closedFnParamParen = false;
      if (inFnParamList) {
        fnParamDepth--;
        if (fnParamDepth <= 0) {
          inFnParamList = false;
          fnParamDepth = 0;
          expectParamName = false;
          closedFnParamParen = true;
        }
      }
      if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth) {
        inVarTypeAnnot = false;
      }
      justDeclaredVar = false;
      prevClosedNonCtrlParen = !closedCtrl;
      prevClosedFnParamParen = closedFnParamParen || (pendingBlockTypeNames.length > 0 && !closedCtrl);
      prevClosedCtrlParen = closedCtrl;
      prevClosedDoWhileParen = closedDoWhile;
      if (closedDoWhile) {
        const nextAfterDw = skipTrivia(code, i + 1, len);
        let dwContinues = false;
        if (nextAfterDw < len) {
          const ncc = code.charCodeAt(nextAfterDw);
          if (ncc === 59) { // ';' -> let ';' handler check else/catch/finally
            dwContinues = true;
          } else if (isIdentStart(ncc)) {
            const nextId = scanJsIdent(code, nextAfterDw, len);
            if (nextId && !nextId.escaped &&
                (nextId.word === 'else' || nextId.word === 'catch' || nextId.word === 'finally')) {
              dwContinues = true;
            }
          }
        }
        if (!dwContinues) {
          popExpiredForScopes(true);
        }
      }
      prevNonWs = ')';
      prevWord = '';
      canStartRegex = closedCtrl;
      stmtStart = closedCtrl;
      expectingDeclKind = '';
      expectingTypeParams = false;
      i++;
      continue;
    }

    if (cc === 123) { // '{'
      const isObjOrExprBrace = !inFnParamList && (pendingExprFnOrClass || (!stmtStart && canStartRegex && prevNonWs !== '=>'));
      if (!inFnParamList) pendingExprFnOrClass = false;
      if ((expectingDeclKind === 'var' || expectingDeclKind === 'lex') && scopeStack.length > 1) {
        const declK = expectingDeclKind;
        const names: string[] = [];
        const close = skipBalancedSimple(code, i, len, 123, 125);
        collectPatternNamesInSpan(code, i + 1, close - 1, names, true);
        for (let p = 0; p < names.length; p++) addDeclaredName(names[p], declK);
        expectingDeclKind = '';
      }
      const isTypeBrace = activeTypeParamAngleDepth > 0 || (inVarTypeAnnot && (prevNonWs === ':' || prevNonWs === '&' || prevNonWs === '|'));
      if (!isTypeBrace && inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth && !inFnParamList && prevClosedNonCtrlParen) {
        inVarTypeAnnot = false;
      }
      braceDepth++;
      if (isTypeBrace) {
        pushScope({ names: new Set(), typeNames: new Set(), kind: 'block', braceDepth, parenDepth, bracketDepth, isExprBrace: false, isFn: false, isTypeBrace: true });
      } else if (inFnParamList) {
        fnParamBraceDepth++;
        expectParamName = false;
        pushScope({ names: new Set(), kind: 'block', braceDepth, parenDepth, bracketDepth, isExprBrace: false, isFn: false });
      } else {
        const isStaticBlk = prevWord === 'static';
        const isArrowBlk = prevNonWs === '=>';
        const isMethodBlk = prevNonWs === ')' && prevClosedNonCtrlParen;
        const isCtrlBlk = prevNonWs === ')' && prevClosedCtrlParen;
        const isFnBlk = pendingFnBodyScope || isArrowBlk || isStaticBlk || isMethodBlk;
        const isClassBody = pendingClassBody && !isFnBlk && !isCtrlBlk;
        const isNestedParamFnBody = fnParamStack.length > 0 && isFnBlk;
        pendingFnBodyScope = false;
        pendingClassBody = false;
        prevClosedNonCtrlParen = false;
        prevClosedFnParamParen = false;
        prevClosedCtrlParen = false;
        if (scopeStack.length > 1) {
          const top = scopeStack[scopeStack.length - 1];
          if (top.kind === 'for' && top.headerClosed && !top.bodyStarted && (top.bodyBraceDepth ?? -1) < 0 && braceDepth === top.braceDepth + 1) {
            top.bodyBraceDepth = braceDepth;
          }
        }
        const names = new Set<string>();
        for (let p = 0; p < pendingBlockNames.length; p++) names.add(pendingBlockNames[p]);
        pendingBlockNames = [];
        const typeNames = new Set<string>();
        for (let p = 0; p < pendingBlockTypeNames.length; p++) typeNames.add(pendingBlockTypeNames[p]);
        pendingBlockTypeNames = [];
        if (pendingArrowNames) {
          for (let p = 0; p < pendingArrowNames.length; p++) names.add(pendingArrowNames[p]);
          pendingArrowNames = null;
        }
        pushScope({ names, typeNames, kind: 'block', braceDepth, parenDepth, bracketDepth, isExprBrace: isObjOrExprBrace && !isCtrlBlk, isFn: isFnBlk, isClassBody, isNestedParamFnBody });
      }
      prevNonWs = '{';
      prevWord = '';
      canStartRegex = true;
      stmtStart = true;
      expectingDeclKind = '';
      if (!isTypeBrace) {
        expectingFnParams = false;
        expectingTypeParams = false;
      }
      justDeclaredVar = false;
      i++;
      continue;
    }

    if (cc === 125) { // '}'
      if (braceDepth > 0) braceDepth--;
      if (inFnParamList && fnParamBraceDepth > 0) fnParamBraceDepth--;
      popExpiredArrowScopes(false);
      popExpiredForScopes(true);
      let closedExprBrace = false;
      let poppedBlk: ScopeEntry | null = null;
      if (scopeStack.length > 1 && scopeStack[scopeStack.length - 1].kind === 'block') {
        poppedBlk = scopeStack.pop()!;
        closedExprBrace = !!poppedBlk.isExprBrace;
      }
      if (poppedBlk && poppedBlk.isNestedParamFnBody && fnParamStack.length > 0) {
        const saved = fnParamStack.pop()!;
        inFnParamList = true;
        fnParamDepth = saved.fnParamDepth;
        fnParamBraceDepth = saved.fnParamBraceDepth;
        fnParamBracketDepth = saved.fnParamBracketDepth;
        fnParamAngleDepth = saved.fnParamAngleDepth;
        expectParamName = saved.expectParamName;
        pendingFnBodyScope = saved.pendingFnBodyScope;
        pendingBlockNames = saved.pendingBlockNames;
        pendingBlockTypeNames = saved.pendingBlockTypeNames;
      }
      const nextAfterBrace = skipTrivia(code, i + 1, len);
      let nextWordAfterBrace = '';
      if (nextAfterBrace < len && isIdentStart(code.charCodeAt(nextAfterBrace))) {
        const nextId = scanJsIdent(code, nextAfterBrace, len);
        if (nextId && !nextId.escaped) nextWordAfterBrace = nextId.word;
      }
      while (scopeStack.length > 1) {
        const top = scopeStack[scopeStack.length - 1];
        const continuesFor = nextWordAfterBrace === 'else' || nextWordAfterBrace === 'catch' ||
                             nextWordAfterBrace === 'finally' ||
                             (nextWordAfterBrace === 'while' && top.pendingDoWhile);
        if (top.kind === 'for' && top.headerClosed &&
            (((top.bodyBraceDepth ?? -1) >= 0 && braceDepth < (top.bodyBraceDepth ?? 0)) ||
             (!closedExprBrace && !continuesFor && (top.bodyBraceDepth ?? -1) < 0 && top.bodyStarted &&
              braceDepth === top.braceDepth && parenDepth === top.parenDepth && bracketDepth === top.bracketDepth) ||
             braceDepth < top.braceDepth)) {
          scopeStack.pop();
          continue;
        }
        break;
      }
      if (inInterfaceStmt && activeTypeParamAngleDepth === 0 && braceDepth === typeStmtBraceDepth) {
        inTypeStmt = false;
        inInterfaceStmt = false;
        typeStmtTypeParams = null;
      }
      i++;
      canStartRegex = !closedExprBrace;
      if (tmplBraceStack.length > 0 && tmplBraceStack[tmplBraceStack.length - 1] === braceDepth) {
        tmplBraceStack.pop();
        canStartRegex = false;
        while (i < len) {
          const c = code.charCodeAt(i);
          if (c === 92) { i += 2; continue; }
          if (c === 96) { i++; break; }
          if (c === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) {
            i += 2;
            tmplBraceStack.push(braceDepth);
            if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth && !inFnParamList && prevClosedNonCtrlParen) {
        inVarTypeAnnot = false;
      }
      braceDepth++;
            pushScope({ names: new Set(), kind: 'block', braceDepth, parenDepth, bracketDepth, isExprBrace: false });
            canStartRegex = true;
            break;
          }
          i++;
        }
      }
      prevNonWs = '}';
      prevWord = '';
      stmtStart = !closedExprBrace;
      expectingDeclKind = '';
      continue;
    }

    if (cc === 91) { // '['
      if ((expectingDeclKind === 'var' || expectingDeclKind === 'lex') && scopeStack.length > 1) {
        const declK = expectingDeclKind;
        const names: string[] = [];
        const close = skipBalancedSimple(code, i, len, 91, 93);
        collectPatternNamesInSpan(code, i + 1, close - 1, names, false);
        for (let p = 0; p < names.length; p++) addDeclaredName(names[p], declK);
        expectingDeclKind = '';
      }
      bracketDepth++;
      if (inFnParamList) {
        fnParamBracketDepth++;
        expectParamName = false;
      }
      prevNonWs = '[';
      prevWord = '';
      canStartRegex = true;
      stmtStart = false;
      justDeclaredVar = false;
      i++;
      continue;
    }

    if (cc === 93) { // ']'
      if (bracketDepth > 0) bracketDepth--;
      popExpiredArrowScopes(false);
      if (inFnParamList && fnParamBracketDepth > 0) fnParamBracketDepth--;
      prevNonWs = ']';
      prevWord = '';
      canStartRegex = false;
      stmtStart = false;
      i++;
      continue;
    }

    // Optional chaining `?.` (when not ternary `?.5`)
    if (cc === 63 && i + 1 < len && code.charCodeAt(i + 1) === 46) {
      const after = i + 2 < len ? code.charCodeAt(i + 2) : 0;
      if (!(after >= 48 && after <= 57)) {
        prevNonWs = '.';
        prevWord = '';
        canStartRegex = true;
        stmtStart = false;
        expectingDeclKind = '';
        justDeclaredVar = false;
        i += 2;
        continue;
      }
    }

    // Numeric literals (`123`, `0xff`, `.5`, `1e-3`, `1n`)
    if ((cc >= 48 && cc <= 57) || (cc === 46 && i + 1 < len && code.charCodeAt(i + 1) >= 48 && code.charCodeAt(i + 1) <= 57)) {
      if (cc === 48 && i + 1 < len) {
        const nx = code.charCodeAt(i + 1);
        if (nx === 120 || nx === 88 || nx === 98 || nx === 66 || nx === 111 || nx === 79) {
          i += 2;
          while (i < len && (isIdentPart(code.charCodeAt(i)) || code.charCodeAt(i) === 95)) i++;
          prevNonWs = 'num';
          prevWord = '';
          canStartRegex = false;
          stmtStart = false;
          expectingDeclKind = '';
          justDeclaredVar = false;
          continue;
        }
      }
      while (i < len && ((code.charCodeAt(i) >= 48 && code.charCodeAt(i) <= 57) || code.charCodeAt(i) === 95)) i++;
      if (i < len && code.charCodeAt(i) === 46 && !(i + 1 < len && code.charCodeAt(i + 1) === 46)) {
        i++;
        while (i < len && ((code.charCodeAt(i) >= 48 && code.charCodeAt(i) <= 57) || code.charCodeAt(i) === 95)) i++;
      }
      if (i < len && (code.charCodeAt(i) === 101 || code.charCodeAt(i) === 69)) {
        i++;
        if (i < len && (code.charCodeAt(i) === 43 || code.charCodeAt(i) === 45)) i++;
        while (i < len && ((code.charCodeAt(i) >= 48 && code.charCodeAt(i) <= 57) || code.charCodeAt(i) === 95)) i++;
      }
      if (i < len && code.charCodeAt(i) === 110) i++;
      prevNonWs = 'num';
      prevWord = '';
      canStartRegex = false;
      stmtStart = false;
      expectingDeclKind = '';
      justDeclaredVar = false;
      continue;
    }

    // Spread / rest `...` (never member access `.`)
    if (cc === 46 && i + 2 < len && code.charCodeAt(i + 1) === 46 && code.charCodeAt(i + 2) === 46) {
      prevNonWs = '...';
      prevWord = '';
      canStartRegex = true;
      stmtStart = false;
      justDeclaredVar = false;
      i += 3;
      continue;
    }

    // Arrow `=>`
    if (cc === 61 && i + 1 < len && code.charCodeAt(i + 1) === 62) {
      const nextTok = skipTrivia(code, i + 2, len);
      const isBlockBody = nextTok < len && code.charCodeAt(nextTok) === 123;
      if (activeTypeParamAngleDepth === 0 && (pendingArrowNames || pendingBlockTypeNames.length > 0) && !isBlockBody) {
        const names = new Set(pendingArrowNames || []);
        const typeNames = new Set(pendingBlockTypeNames);
        pendingArrowNames = null;
        pendingBlockTypeNames = [];
        pushScope({ names, typeNames, kind: 'arrowExpr', braceDepth, parenDepth, bracketDepth });
      }
      prevNonWs = '=>';
      prevWord = '';
      canStartRegex = true;
      stmtStart = false;
      expectingDeclKind = '';
      justDeclaredVar = false;
      i += 2;
      continue;
    }

    const id = (isIdentStart(cc) || cc === 92) ? scanJsIdent(code, i, len) : null;
    if (id) {
      const startOff = toOffset(i);
      const endOff = toOffset(id.end);
      i = id.end;
      const word = id.word;
      const kw = !id.escaped ? word : '';

      if (inRanges(startOff, importRanges) || inRanges(startOff, reexportRanges)) {
        prevNonWs = 'id';
        prevWord = kw;
        canStartRegex = false;
        stmtStart = false;
        continue;
      }

      // Single-parameter arrow function `param => ...` (including `async param => ...`)
      if (prevNonWs !== '.' && kw !== 'async') {
        const afterId = skipTrivia(code, i, len);
        if (afterId + 1 < len && code.charCodeAt(afterId) === 61 && code.charCodeAt(afterId + 1) === 62) {
          pendingArrowNames = [word];
          prevNonWs = 'id';
          prevWord = kw;
          canStartRegex = false;
          stmtStart = false;
          continue;
        }
      }

      if (inFnParamList && expectParamName && fnParamDepth === 1 && fnParamBraceDepth === 0 && fnParamBracketDepth === 0) {
        if (kw !== 'public' && kw !== 'private' && kw !== 'protected' && kw !== 'readonly' && kw !== 'override') {
          expectParamName = false;
          justDeclaredVar = true;
          prevNonWs = 'id';
          prevWord = kw;
          canStartRegex = false;
          stmtStart = false;
          continue;
        }
      }

      if (expectingDeclKind === 'expr') {
        pendingBlockNames.push(word);
        if (pendingClassBody) pendingBlockTypeNames.push(word);
        expectingDeclKind = '';
        prevNonWs = 'id';
        prevWord = kw;
        canStartRegex = false;
        stmtStart = false;
        continue;
      }

      if (expectingDeclKind === 'var' || expectingDeclKind === 'lex' || expectingDeclKind === 'fn' || expectingDeclKind === 'class' || expectingDeclKind === 'type') {
        const dk = expectingDeclKind;
        addDeclaredName(word, dk);
        expectingDeclKind = '';
        justDeclaredVar = dk !== 'type';
        expectingTypeParams = (dk === 'fn' || dk === 'class' || dk === 'type');
        prevNonWs = 'id';
        prevWord = kw;
        canStartRegex = false;
        stmtStart = false;
        continue;
      }

      if (kw === 'const' || kw === 'let' || kw === 'var') {
        expectingDeclKind = kw === 'var' ? 'var' : 'lex';
        if (activeTypeParamAngleDepth === 0 && prevWord !== 'as') {
          if (braceDepth === typeStmtBraceDepth) { inTypeStmt = false; inInterfaceStmt = false; typeStmtTypeParams = null; }
          if (!inFnParamList) { pendingBlockNames = []; pendingBlockTypeNames = []; pendingFnBodyScope = false; inVarTypeAnnot = false; }
        }
        prevNonWs = 'kw';
        prevWord = kw;
        canStartRegex = false;
        stmtStart = false;
        continue;
      }

      if (kw === 'catch') {
        expectingDeclKind = 'catch';
        prevNonWs = 'kw';
        prevWord = kw;
        canStartRegex = false;
        stmtStart = false;
        continue;
      }

      if (kw === 'function' || kw === 'class') {
        if (prevNonWs !== '.' && !inFnParamList) {
          pendingBlockNames = [];
          pendingBlockTypeNames = [];
          pendingFnBodyScope = false;
          inVarTypeAnnot = false;
          prevClosedFnParamParen = false;
        }
        expectingDeclKind = stmtStart ? (kw === 'class' ? 'class' : 'fn') : 'expr';
        pendingExprFnOrClass = !stmtStart;
        if (kw === 'function') expectingFnParams = true;
        if (kw === 'class' && prevNonWs !== '.') pendingClassBody = true;
        if (braceDepth === 0) { inTypeStmt = false; inInterfaceStmt = false; typeStmtTypeParams = null; }
        prevNonWs = 'kw';
        prevWord = kw;
        canStartRegex = false;
        stmtStart = false;
        continue;
      }

      if (stmtStart && (kw === 'type' || kw === 'interface')) {
        const afterKw = skipTrivia(code, i, len);
        const afterCc = afterKw < len ? code.charCodeAt(afterKw) : 0;
        if (isIdentStart(afterCc) || afterCc === 92) {
          inTypeStmt = true;
          typeStmtBraceDepth = braceDepth;
          typeStmtBracketDepth = bracketDepth;
          typeStmtParenDepth = parenDepth;
          inInterfaceStmt = (kw === 'interface');
          typeStmtTypeParams = null;
          expectingDeclKind = 'type';
          prevNonWs = 'kw';
          prevWord = kw;
          canStartRegex = false;
          stmtStart = false;
          continue;
        }
      }

      expectingDeclKind = '';

      if (prevNonWs !== '.') {
        const look = skipTrivia(code, i, len);
        const nextCh = look < len ? code[look] : '';
        const isObjPropKey = (prevNonWs === '{' || prevNonWs === ',') && nextCh === ':';
        const inExportNamed = inRanges(startOff, exportNamedRanges);
        const isExportAlias = inExportNamed && prevWord === 'as';
        if (!isObjPropKey && !isExportAlias) {
          const binding = bindingsByLocal.get(word);
          const isTypePos = !!(prevWord !== 'typeof' && (inTypeStmt || inVarTypeAnnot || activeTypeParamAngleDepth > 0 || prevWord === 'as' || prevWord === 'satisfies' || prevWord === 'implements'));
          if (binding && !isShadowed(word, isTypePos)) {
            let refKind: AnalyzerTypes.SymbolReference['kind'] = binding.isType ? 'type' : 'value';
            if (inExportNamed) {
              refKind = 'reexport';
            } else if (binding.isType || isTypePos) {
              refKind = 'type';
            } else if (nextCh === '(') {
              refKind = 'call';
            } else if (nextCh === '.' || nextCh === '[' || (nextCh === '?' && look + 1 < len && code[look + 1] === '.')) {
              refKind = 'member';
            }
            binding.used = true;
            binding.references.push({ start: startOff, end: endOff, kind: refKind });
            let refScopes = bindingRefScopes.get(binding);
            if (!refScopes) {
              refScopes = [];
              bindingRefScopes.set(binding, refScopes);
            }
            const activeIds: number[] = [];
            for (let s = 1; s < scopeStack.length; s++) activeIds.push(scopeStack[s].id);
            refScopes.push({ ids: activeIds, isTypePos });
          }
        }
      }

      prevWasStmtStartIdent = stmtStart && prevNonWs !== '.' && !inTypeStmt && !inVarTypeAnnot;
      prevWasMemberName = prevNonWs !== '.' && !inTypeStmt && !inVarTypeAnnot &&
        (stmtStart || prevNonWs === ',' || prevWord === 'async' || prevWord === 'static' ||
         prevWord === 'public' || prevWord === 'private' || prevWord === 'protected' ||
         prevWord === 'override' || prevWord === 'get' || prevWord === 'set');
      if (kw === 'export' && prevNonWs !== '.' && braceDepth === 0) {
        inTypeStmt = false; inInterfaceStmt = false; typeStmtTypeParams = null;
        pendingBlockNames = []; pendingBlockTypeNames = []; pendingFnBodyScope = false; inVarTypeAnnot = false;
        stmtStart = true;
      } else if (stmtStart && (kw === 'default' || kw === 'async' || kw === 'declare' || kw === 'abstract')) {
        // Keep stmtStart true so `export async function f()` / `export default class C` remain declarations.
      } else {
        stmtStart = false;
      }
      justDeclaredVar = false;
      canStartRegex = prevNonWs !== '.' && REGEX_KEYWORDS.has(kw);
      if (prevNonWs !== '.' && scopeStack.length > 1) {
        const ftop = scopeStack[scopeStack.length - 1];
        if (ftop.kind === 'for' && ftop.headerClosed && (ftop.bodyBraceDepth ?? -1) < 0 &&
            braceDepth === ftop.braceDepth && parenDepth === ftop.parenDepth && bracketDepth === ftop.bracketDepth) {
          if (kw === 'do') ftop.pendingDoWhile = true;
          else if (kw === 'while' && ftop.pendingDoWhile) { ftop.pendingDoWhile = false; pendingDoWhileParen = true; }
        }
      }
      prevWasFor = kw === 'for' || (kw === 'await' && prevWasFor);
      prevNonWs = 'id';
      prevWord = kw;
      continue;
    }

    const ch = code[i];
    if (ch === ';') {
      popExpiredArrowScopes(true);
      const nextAfterSemi = skipTrivia(code, i + 1, len);
      let nextWordAfterSemi = '';
      if (nextAfterSemi < len && isIdentStart(code.charCodeAt(nextAfterSemi))) {
        const nextId = scanJsIdent(code, nextAfterSemi, len);
        if (nextId && !nextId.escaped) nextWordAfterSemi = nextId.word;
      }
      const ftopSemi = scopeStack.length > 1 ? scopeStack[scopeStack.length - 1] : null;
      const semiContinuesFor = ftopSemi && ftopSemi.kind === 'for' && ftopSemi.headerClosed && (ftopSemi.bodyBraceDepth ?? -1) < 0 &&
        (nextWordAfterSemi === 'else' || nextWordAfterSemi === 'catch' || nextWordAfterSemi === 'finally' ||
         (nextWordAfterSemi === 'while' && ftopSemi.pendingDoWhile));
      if (!semiContinuesFor) {
        popExpiredForScopes(true);
      }
      stmtStart = true;
      canStartRegex = true;
      if (inTypeStmt && braceDepth === typeStmtBraceDepth) {
        inTypeStmt = false;
        inInterfaceStmt = false;
        typeStmtTypeParams = null;
      }
      inVarTypeAnnot = false;
      justDeclaredVar = false;
      expectingDeclKind = '';
      expectingFnParams = false;
      expectingTypeParams = false;
      pendingBlockNames = [];
      pendingBlockTypeNames = [];
      prevClosedFnParamParen = false;
      inClassFieldInit = false;
    } else if (ch === ':') {
      const isLabelColon = !justDeclaredVar && prevNonWs === 'id' && prevWasStmtStartIdent;
      const topBlk = scopeStack[scopeStack.length - 1];
      const isClassFieldColon = !!(topBlk && topBlk.isClassBody && !inClassFieldInit &&
        braceDepth === topBlk.braceDepth && parenDepth === topBlk.parenDepth && bracketDepth === topBlk.bracketDepth &&
        (prevNonWs === 'id' || prevNonWs === '!' || prevNonWs === '?'));
      if (justDeclaredVar || (prevNonWs === ')' && prevClosedFnParamParen) || isClassFieldColon) {
        inVarTypeAnnot = true;
        varTypeAnnotBraceDepth = braceDepth;
        justDeclaredVar = false;
      }
      canStartRegex = true;
      stmtStart = isLabelColon;
      prevWasStmtStartIdent = false;
    } else if (ch === '=') {
      if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth) {
        inVarTypeAnnot = false;
      }
      const topEq = scopeStack[scopeStack.length - 1];
      if (topEq && topEq.isClassBody && braceDepth === topEq.braceDepth && parenDepth === topEq.parenDepth && bracketDepth === topEq.bracketDepth) {
        inClassFieldInit = true;
      }
      if (inFnParamList) {
        expectParamName = false;
      }
      canStartRegex = true;
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === '<') {
      if (activeTypeParamAngleDepth > 0) {
        activeTypeParamAngleDepth++;
      } else if (expectingTypeParams || (!inVarTypeAnnot && !inTypeStmt && (prevNonWs === '(' || prevNonWs === '=' || prevNonWs === ',' || prevNonWs === ':' || prevNonWs === 'id' || prevWord === 'return' || prevWord === 'async'))) {
        const tpNames: string[] = [];
        const endTp = collectTypeParamNames(code, i, len, tpNames);
        if (endTp > i && tpNames.length > 0) {
          const afterTp = skipTrivia(code, endTp, len);
          const afterCh = afterTp < len ? code[afterTp] : '';
          let isMethodTp = false;
          if (!expectingTypeParams && prevNonWs === 'id' && prevWasMemberName && afterCh === '(') {
            const closeP = skipBalancedSimple(code, afterTp, len, 40, 41);
            const afterP = skipTrivia(code, closeP, len);
            const afterPCh = afterP < len ? code[afterP] : '';
            const topM = scopeStack[scopeStack.length - 1];
            if (topM && (topM.isClassBody || topM.isExprBrace) &&
                braceDepth === topM.braceDepth && parenDepth === topM.parenDepth && bracketDepth === topM.bracketDepth &&
                (afterPCh === '{' || afterPCh === ':')) {
              isMethodTp = true;
            }
          }
          const isValidTp = expectingTypeParams || isMethodTp || (prevNonWs !== 'id' && afterCh === '(' && isArrowAfterParen(code, afterTp, len) > 0);
          if (isValidTp) {
            expectingTypeParams = false;
            if (isMethodTp) expectingFnParams = true;
            if (inTypeStmt) {
              typeStmtTypeParams = new Set(tpNames);
            } else {
              for (let p = 0; p < tpNames.length; p++) pendingBlockTypeNames.push(tpNames[p]);
            }
            activeTypeParamList = new Set(tpNames);
            activeTypeParamAngleDepth = 1;
          }
        }
      }
      expectingTypeParams = false;
      if (inFnParamList && (inVarTypeAnnot || fnParamAngleDepth > 0)) {
        fnParamAngleDepth++;
      }
      canStartRegex = true;
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === '>') {
      if (activeTypeParamAngleDepth > 0) {
        activeTypeParamAngleDepth--;
        if (activeTypeParamAngleDepth === 0) activeTypeParamList = null;
      }
      if (inFnParamList && fnParamAngleDepth > 0) {
        fnParamAngleDepth--;
      }
      canStartRegex = true;
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === ',') {
      popExpiredArrowScopes(true);
      if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth && fnParamAngleDepth === 0) {
        inVarTypeAnnot = false;
      }
      if (inFnParamList && fnParamDepth === 1 && fnParamBraceDepth === 0 && fnParamBracketDepth === 0 && fnParamAngleDepth === 0) {
        expectParamName = true;
      }
      canStartRegex = true;
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === '*' && prevWord === 'function') {
      canStartRegex = false;
      stmtStart = false;
      prevNonWs = ch;
      i++;
      continue;
    } else if ((ch === '+' || ch === '-') && i + 1 < len && code[i + 1] === ch) {
      // `++` / `--`
      stmtStart = false;
      prevNonWs = ch + ch;
      prevWord = '';
      i += 2;
      continue;
    } else {
      stmtStart = false;
      canStartRegex = ch !== '.';
      if (ch !== '?' && ch !== '!') {
        expectingDeclKind = '';
        justDeclaredVar = false;
      }
    }
    prevNonWs = ch;
    prevWord = '';
    i++;
  }

  if (uncertain) {
    // A name that is reported as unused gets removed, so every name that occurs at all counts as used.
    for (let p = 0; p < len;) {
      const id = isIdentStart(text.charCodeAt(p)) ? scanJsIdent(text, p, len) : null;
      if (!id) { p++; continue; }
      const binding = bindingsByLocal.get(id.word);
      const start = toOffset(p);
      if (binding && !binding.used && !inRanges(start, importRanges)) {
        binding.used = true;
        binding.references.push({ start, end: toOffset(id.end), kind: binding.isType ? 'type' : 'value' });
      }
      p = id.end;
    }
  }

  const unusedImports = bindingList.filter(b => !b.used);
  return {
    file,
    bindings: bindingList,
    unusedImports,
  };
}

module.exports = {
  analyzeModuleSymbolUsage,
};
