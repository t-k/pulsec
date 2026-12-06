'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { emitDeclarations, emitDeclarationsSync } = require('./dts-batch.cjs');

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function isRelativeSpec(spec) {
  return spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
}

function normalizeVirtualPath(p) {
  const posix = toPosix(p);
  const norm = path.posix.normalize(posix);
  return norm.startsWith('./') ? norm.slice(2) : norm;
}

function resolveModuleSpec(fromFile, spec, fileMap) {
  if (!isRelativeSpec(spec)) return null;
  const fromDir = path.posix.dirname(fromFile);
  const joined = normalizeVirtualPath(path.posix.join(fromDir, spec));

  const candidates = [];
  const addExtCandidates = base => {
    candidates.push(base);
    candidates.push(`${base}.ts`, `${base}.mts`, `${base}.cts`, `${base}.tsx`);
    candidates.push(`${base}/index.ts`, `${base}/index.mts`, `${base}/index.cts`, `${base}/index.tsx`);
  };

  // Support TS ESM extension mapping: `./foo.js` -> `./foo.ts` / `./foo.tsx`, `.mjs` -> `.mts`, `.cjs` -> `.cts`.
  if (/\.mjs$/i.test(joined)) {
    candidates.push(joined.replace(/\.mjs$/i, '.mts'));
  } else if (/\.cjs$/i.test(joined)) {
    candidates.push(joined.replace(/\.cjs$/i, '.cts'));
  } else if (/\.jsx$/i.test(joined)) {
    candidates.push(joined.replace(/\.jsx$/i, '.tsx'));
  } else if (/\.js$/i.test(joined)) {
    candidates.push(joined.replace(/\.js$/i, '.ts'), joined.replace(/\.js$/i, '.tsx'));
  }
  addExtCandidates(joined);

  if (fileMap) {
    for (const c of candidates) {
      if (Object.prototype.hasOwnProperty.call(fileMap, c)) return c;
    }
    return null;
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore fs errors
    }
  }
  return null;
}

function readSource(filePath, fileMap) {
  if (fileMap) return fileMap[filePath];
  return fs.readFileSync(filePath);
}

// Identifiers follow ECMAScript (Unicode ID_Start / ID_Continue), not just ASCII: `export const 日本語`
// must be bundled like any other name. Code units of surrogate pairs count as identifier parts, so a
// name made of astral characters is never split.
const NON_ASCII_ID_START = /[\p{ID_Start}]/u;
const NON_ASCII_ID_PART = /[\p{ID_Continue}\u200C\u200D]/u;

// Global name reservation is conservative, including words in comments and literals.
// Ignore out-of-range escapes in that text while decoding all valid identifier escapes.
function decodeIdentifierEscapes(text) {
  return text.replace(/\\u(?:\{([\da-fA-F]+)\}|([\da-fA-F]{4}))/g, (raw, braced, fixed) => {
    const point = parseInt(braced || fixed, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
  });
}

// An IdentifierName as written, Unicode escapes included. Decode a match before comparing names:
// `D\u0061te` and `Date` are the same binding.
const IDENTIFIER_SOURCE = String.raw`(?:[\p{ID_Start}$_]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})(?:[\p{ID_Continue}$\u200C\u200D]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})*`;
const identifierPattern = (template, flags) => new RegExp(template.replaceAll('@ID', IDENTIFIER_SOURCE), flags);
const DECLARATION_HEADER = identifierPattern(String.raw`^(?:(?:export|default|declare|abstract|const)\s+)*(?:const|let|var|function|class|interface|type|enum|namespace)\s+(@ID)`, 'u');

function isIdStartChar(c) {
  if (c < 128) return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  if (c >= 0xd800 && c <= 0xdfff) return true;
  return NON_ASCII_ID_START.test(String.fromCharCode(c));
}

function isIdPartChar(c) {
  if (c < 128) return isIdStartChar(c) || (c >= 48 && c <= 57);
  if (c >= 0xd800 && c <= 0xdfff) return true;
  return NON_ASCII_ID_PART.test(String.fromCharCode(c));
}

function skipWsAndComments(text, pos) {
  const len = text.length;
  while (pos < len) {
    const c = text[pos];
    if (/\s/.test(c)) { pos++; continue; }
    if (c === '/' && text[pos + 1] === '/') {
      pos += 2;
      while (pos < len && text[pos] !== '\n' && text[pos] !== '\r' && text[pos] !== '\u2028' && text[pos] !== '\u2029') pos++;
      continue;
    }
    if (c === '/' && text[pos + 1] === '*') {
      const end = text.indexOf('*/', pos + 2);
      pos = end < 0 ? len : end + 2;
      continue;
    }
    break;
  }
  return pos;
}

function readQuotedString(text, pos) {
  const len = text.length;
  const q = text[pos];
  if (q !== '"' && q !== "'") return null;
  let i = pos + 1;
  while (i < len && text[i] !== q) {
    if (text[i] === '\\') i += 2;
    else if (text[i] === '\n' || text[i] === '\r') return null;
    else i++;
  }
  if (i >= len) return null;
  return { value: text.slice(pos + 1, i), end: i + 1 };
}

// Syntactically extracts relative module specifiers from:
// - `import ... from "./spec"` / `import "./spec"`
// - `export ... from "./spec"` (including multiline `export *\n from "./spec"`)
// - `import("./spec")` type queries
// Does NOT capture string values in variable initializers like `export const path: string = "./d";`.
function extractRelativeSpecifiers(sourceText) {
  const specs = [];
  const len = sourceText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const templateBraceStack = [];

  while (i < len) {
    const c = sourceText[i];
    if (c === '/' && sourceText[i + 1] === '/') {
      i += 2;
      while (i < len && sourceText[i] !== '\n' && sourceText[i] !== '\r' && sourceText[i] !== '\u2028' && sourceText[i] !== '\u2029') i++;
      continue;
    }
    if (c === '/' && sourceText[i + 1] === '*') {
      const end = sourceText.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const s = readQuotedString(sourceText, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (c === '`') {
      i++;
      let hitExpr = false;
      while (i < len && sourceText[i] !== '`') {
        if (sourceText[i] === '\\') { i += 2; continue; }
        if (sourceText[i] === '$' && sourceText[i + 1] === '{') {
          i += 2;
          braceDepth++;
          templateBraceStack.push(braceDepth);
          hitExpr = true;
          break;
        }
        i++;
      }
      if (!hitExpr && i < len && sourceText[i] === '`') i++;
      continue;
    }
    if (c === '\\') { i = skipIdentifierEscape(sourceText, i); continue; }
    if (c === '{') { braceDepth++; i++; continue; }
    if (c === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        if (braceDepth > 0) braceDepth--;
        i++;
        let hitExpr = false;
        while (i < len && sourceText[i] !== '`') {
          if (sourceText[i] === '\\') { i += 2; continue; }
          if (sourceText[i] === '$' && sourceText[i + 1] === '{') {
            i += 2;
            braceDepth++;
            templateBraceStack.push(braceDepth);
            hitExpr = true;
            break;
          }
          i++;
        }
        if (!hitExpr && i < len && sourceText[i] === '`') i++;
        continue;
      }
      if (braceDepth > 0) braceDepth--;
      i++;
      continue;
    }
    if (c === '(') { parenDepth++; i++; continue; }
    if (c === ')') { if (parenDepth > 0) parenDepth--; i++; continue; }
    if (c === '[') { bracketDepth++; i++; continue; }
    if (c === ']') { if (bracketDepth > 0) bracketDepth--; i++; continue; }

    // Inline `import("./spec")` type query anywhere in types
    if (sourceText.startsWith('import', i) &&
        (i === 0 || !isIdPartChar(sourceText.charCodeAt(i - 1))) &&
        !isIdPartChar(sourceText.charCodeAt(i + 6) || 0)) {
      const afterImp = skipWsAndComments(sourceText, i + 6);
      if (sourceText[afterImp] === '(') {
        const argPos = skipWsAndComments(sourceText, afterImp + 1);
        const q = readQuotedString(sourceText, argPos);
        if (q) {
          const closePos = skipWsAndComments(sourceText, q.end);
          if (sourceText[closePos] === ')' && isRelativeSpec(q.value)) {
            specs.push(q.value);
          }
          i = closePos + 1;
          continue;
        }
      }
    }

    // Top-level `import ...` or `export ... from "..."`
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 &&
        (sourceText.startsWith('import', i) || sourceText.startsWith('export', i)) &&
        (i === 0 || !isIdPartChar(sourceText.charCodeAt(i - 1))) &&
        !isIdPartChar(sourceText.charCodeAt(i + 6) || 0)) {
      const isImport = sourceText[i] === 'i';
      let j = skipWsAndComments(sourceText, i + 6);

      if (isImport) {
        // Side-effect import `import "./x";`
        if (sourceText[j] === '"' || sourceText[j] === "'") {
          const q = readQuotedString(sourceText, j);
          if (q && isRelativeSpec(q.value)) specs.push(q.value);
          i = q ? q.end : j + 1;
          continue;
        }
      } else {
        // Only `export * ... from "..."` or `export [type] { ... } from "..."` have a module specifier.
        let p = j;
        if (sourceText.startsWith('type', p) && !isIdPartChar(sourceText.charCodeAt(p + 4) || 0)) {
          p = skipWsAndComments(sourceText, p + 4);
        }
        if (sourceText[p] !== '{' && sourceText[p] !== '*') {
          i += 6;
          continue;
        }
      }

      // Scan forward until `from "..."` at depth 0, or `;` / non-re-export token.
      let dBrace = 0;
      while (j < len) {
        j = skipWsAndComments(sourceText, j);
        if (j >= len) break;
        const ch = sourceText[j];
        if (ch === '\\') { j = skipIdentifierEscape(sourceText, j); continue; }
        if (ch === '{') { dBrace++; j++; continue; }
        if (ch === '}') { if (dBrace > 0) dBrace--; j++; continue; }
        if (ch === ';' && dBrace === 0) { j++; break; }
        if (dBrace === 0 && sourceText.startsWith('from', j) &&
            !isIdPartChar(sourceText.charCodeAt(j + 4) || 0)) {
          const specPos = skipWsAndComments(sourceText, j + 4);
          const q = readQuotedString(sourceText, specPos);
          if (q) {
            if (isRelativeSpec(q.value)) specs.push(q.value);
            j = q.end;
            break;
          }
        }
        if (ch === '"' || ch === "'") {
          const q = readQuotedString(sourceText, j);
          j = q ? q.end : j + 1;
          continue;
        }
        j++;
      }
      i = j;
      continue;
    }

    i++;
  }
  return specs;
}

// Returns the position after a backslash outside strings and comments: in declarations it can only
// start an identifier escape, and the braces of `\u{...}` belong to the name, not to a block.
function skipIdentifierEscape(text, i) {
  if (text[i + 1] === 'u' && text[i + 2] === '{') {
    const end = text.indexOf('}', i + 3);
    return end < 0 ? text.length : end + 1;
  }
  return i + 2;
}

// Splits emitted `.d.ts` text into top-level statements while respecting comments, strings, and `{ ... }` blocks.
function splitDtsStatements(dtsCode) {
  const stmts = [];
  const len = dtsCode.length;
  let i = 0;

  while (i < len) {
    i = skipWsAndComments(dtsCode, i);
    if (i >= len) break;

    const start = i;
    let brace = 0, paren = 0, bracket = 0;
    let sawBlock = false;
    const headSlice = dtsCode.slice(i, i + 80);
    const isBlockDecl = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(?:interface|class|enum|namespace)\b/.test(headSlice);

    while (i < len) {
      const c = dtsCode[i];
      if (c === '/' && dtsCode[i + 1] === '/') {
        i += 2;
        while (i < len && dtsCode[i] !== '\n' && dtsCode[i] !== '\r' && dtsCode[i] !== '\u2028' && dtsCode[i] !== '\u2029') i++;
        continue;
      }
      if (c === '/' && dtsCode[i + 1] === '*') {
        const end = dtsCode.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const s = readQuotedString(dtsCode, i);
        i = s ? s.end : i + 1;
        continue;
      }
      if (c === '`') {
        i++;
        while (i < len && dtsCode[i] !== '`') {
          if (dtsCode[i] === '\\') i += 2;
          else i++;
        }
        i++;
        continue;
      }
      if (c === '\\') {
        i = skipIdentifierEscape(dtsCode, i);
        continue;
      }
      if (c === '(') paren++;
      else if (c === ')') { if (paren > 0) paren--; }
      else if (c === '[') bracket++;
      else if (c === ']') { if (bracket > 0) bracket--; }
      else if (c === '{') { brace++; sawBlock = true; }
      else if (c === '}') {
        if (brace > 0) brace--;
        if (isBlockDecl && sawBlock && brace === 0 && paren === 0 && bracket === 0) {
          i++;
          while (i < len && (dtsCode[i] === ' ' || dtsCode[i] === '\t')) i++;
          if (dtsCode[i] === ';') i++;
          break;
        }
      } else if (c === ';' && brace === 0 && paren === 0 && bracket === 0) {
        i++;
        break;
      } else if ((c === '\n' || c === '\r') && brace === 0 && paren === 0 && bracket === 0 && i > start) {
        // Support semicolonless `.d.ts` declarations separated by newline before a new top-level statement keyword.
        let nextPos = i + 1;
        while (nextPos < len && (dtsCode[nextPos] === ' ' || dtsCode[nextPos] === '\t' || dtsCode[nextPos] === '\n' || dtsCode[nextPos] === '\r')) {
          nextPos++;
        }
        if (/^(?:export|import|declare|type|interface|class|enum|const|let|var|function|abstract|namespace)\b/.test(dtsCode.slice(nextPos, nextPos + 20))) {
          break;
        }
      }
      i++;
    }
    const stmt = dtsCode.slice(start, i).trim();
    if (stmt) stmts.push({ text: stmt, start });
  }
  return stmts;
}

// Binds one declaration module on its own (no lib, no imports followed). Returns null on syntax errors.
// `cache` (source text -> result) lets one bundle bind each module once.
function bindDeclarationModule(ts, source, cache) {
  if (cache && cache.has(source)) return cache.get(source);
  const bound = bindDeclarationModuleUncached(ts, source);
  if (cache) cache.set(source, bound);
  return bound;
}

function bindDeclarationModuleUncached(ts, source) {
  const input = 'module.d.ts';
  const sf = ts.createSourceFile(input, source, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length) return null;
  const options = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === input ? sf : undefined;
  return { sf, checker: ts.createProgram([input], options, host).getTypeChecker() };
}

// Names among `candidates` that the module reads from the global scope: references that no binding
// of the module declares, and references to its own `declare global` augmentations. Once modules
// share one scope, a declaration of such a name in another module would capture the reference.
// Declaration names, member names, and the names of other modules in import and export lists are
// not references. Without TypeScript this returns null.
function globalReferences(source, candidates, cache) {
  let ts;
  try {
    ts = require('typescript');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return null;
  }
  const found = new Set();
  const bound = bindDeclarationModule(ts, source, cache);
  if (!bound) return found;
  const { sf, checker } = bound;
  const inGlobalAugmentation = decl => {
    for (let n = decl.parent; n; n = n.parent) {
      if (ts.isModuleDeclaration(n) && ts.isGlobalScopeAugmentation(n)) return true;
    }
    return false;
  };
  // An unresolved name comes back as the checker's placeholder symbol, which has no declarations.
  const isGlobal = symbol => !symbol || !symbol.declarations || !symbol.declarations.length || symbol.declarations.some(inGlobalAugmentation);
  const referencedSymbol = node => {
    const p = node.parent;
    if (ts.isExportSpecifier(p)) {
      // `export { X as Y }`: only the local X of an export without `from` is a reference.
      if (p.parent.parent.moduleSpecifier || node !== (p.propertyName || p.name)) return false;
      return checker.getExportSpecifierLocalTargetSymbol(p);
    }
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return false;
    if ((ts.isQualifiedName(p) && p.right === node) || (ts.isPropertyAccessExpression(p) && p.name === node)) return false;
    if (p.name === node || p.propertyName === node || p.parameterName === node || p.qualifier === node) return false;
    return checker.getSymbolAtLocation(node);
  };
  const visit = node => {
    if (ts.isIdentifier(node) && !found.has(node.text) && candidates(node.text)) {
      const symbol = referencedSymbol(node);
      if (symbol !== false && isGlobal(symbol)) found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// Bind the original declaration module, including its imports and merged namespaces.
// Only edit identifiers that refer to one of the module bindings being moved.
function renameDeclarations(file, source, decls, renames, diagnostics, cache) {
  if (!renames.size) return;
  const fail = (message, start = 0, end = start) => {
    diagnostics.push({ file, code: 'UNSAFE_DECLARATION_RENAME', severity: 'error', message, start, end });
  };
  let ts;
  try {
    ts = require('typescript');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    // The native-only path can still rename headers when no body mentions a moving binding.
    for (const d of decls) {
      const header = DECLARATION_HEADER.exec(d.raw);
      const end = header && decodeIdentifierEscapes(header[1]) === d.name ? header[0].length : 0;
      const body = decodeIdentifierEscapes(d.raw.slice(end));
      if (Array.from(body.matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/gu)).some(m => renames.has(m[0]))) {
        fail('Install TypeScript to resolve declaration names across nested scopes', d.start);
        return;
      }
      if (end && renames.has(d.name)) d.raw = d.raw.slice(0, end - header[1].length) + renames.get(d.name) + d.raw.slice(end);
    }
    return;
  }
  const bound = bindDeclarationModule(ts, source, cache);
  if (!bound) {
    fail('Cannot resolve names in a declaration module with syntax errors');
    return;
  }
  const { sf, checker } = bound;
  const meanings = ts.SymbolFlags.Type | ts.SymbolFlags.Value | ts.SymbolFlags.Namespace | ts.SymbolFlags.Alias;
  const top = name => checker.resolveName(name, sf, meanings, false);
  const symbols = new Map();
  for (const [name, target] of renames) {
    const symbol = top(name);
    if (!symbol) {
      fail(`Cannot resolve the declaration binding "${name}"`);
      return;
    }
    symbols.set(symbol, target);
  }
  const statements = new Map(sf.statements.map(st => [st.getStart(sf), st]));
  for (const d of decls) {
    const st = statements.get(d.start);
    if (!st || st.end > d.start + d.raw.length) {
      fail('Cannot align the declaration with its syntax tree', d.start);
      return;
    }
    let text = '', from = d.start;
    const visit = node => {
      if (ts.isIdentifier(node) && renames.has(node.text)) {
        const spec = node.parent;
        const localExport = ts.isExportSpecifier(spec) && !spec.parent.parent.moduleSpecifier &&
          node === (spec.propertyName || spec.name);
        const symbol = localExport ? checker.getExportSpecifierLocalTargetSymbol(spec) : checker.getSymbolAtLocation(node);
        const target = symbols.get(symbol);
        if (target) {
          const visible = checker.resolveName(target, node, meanings, false);
          if (visible && visible !== top(target)) {
            fail(`Renaming "${node.text}" to "${target}" would capture a nested binding`, node.getStart(sf), node.end);
            return;
          }
          text += source.slice(from, node.getStart(sf)) + target;
          if (localExport && !spec.propertyName) text += ` as ${node.getText(sf)}`;
          from = node.end;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(st);
    if (from !== d.start) d.raw = text + source.slice(from, d.start + d.raw.length);
  }
}

function rebaseExternalSpec(entryFile, fromFile, spec) {
  if (!isRelativeSpec(spec)) return spec;
  const fromDir = path.posix.dirname(toPosix(fromFile));
  const entryDir = path.posix.dirname(toPosix(entryFile));
  if (fromDir === entryDir) return spec;
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  const rel = path.posix.relative(entryDir, joined);
  if (!rel) return '.';
  return rel.startsWith('.') ? rel : `./${rel}`;
}

// Replaces inline `import("./rel").Member` type queries with resolved global symbols
// without modifying string literals or comments (while descending into template `${...}` expressions).
function rewriteInlineImportTypes(stmt, filePath, fileMap, resolveExportFn, diagnostics, resolveSpec, entryFile) {
  if (!stmt.includes('import(')) return stmt;
  const len = stmt.length;
  let out = '';
  let lastCopy = 0;
  let i = 0;
  let braceDepth = 0;
  const templateBraceStack = [];
  while (i < len) {
    const ch = stmt[i];
    if (ch === '/' && stmt[i + 1] === '/') {
      i += 2;
      while (i < len && stmt[i] !== '\n' && stmt[i] !== '\r' && stmt[i] !== '\u2028' && stmt[i] !== '\u2029') i++;
      continue;
    }
    if (ch === '/' && stmt[i + 1] === '*') {
      const end = stmt.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const s = readQuotedString(stmt, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === '`') {
      i++;
      let hitExpr = false;
      while (i < len && stmt[i] !== '`') {
        if (stmt[i] === '\\') { i += 2; continue; }
        if (stmt[i] === '$' && stmt[i + 1] === '{') {
          i += 2;
          braceDepth++;
          templateBraceStack.push(braceDepth);
          hitExpr = true;
          break;
        }
        i++;
      }
      if (!hitExpr && i < len && stmt[i] === '`') i++;
      continue;
    }
    if (ch === '\\') { i = skipIdentifierEscape(stmt, i); continue; }
    if (ch === '{') { braceDepth++; i++; continue; }
    if (ch === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        if (braceDepth > 0) braceDepth--;
        i++;
        let hitExpr = false;
        while (i < len && stmt[i] !== '`') {
          if (stmt[i] === '\\') { i += 2; continue; }
          if (stmt[i] === '$' && stmt[i + 1] === '{') {
            i += 2;
            braceDepth++;
            templateBraceStack.push(braceDepth);
            hitExpr = true;
            break;
          }
          i++;
        }
        if (!hitExpr && i < len && stmt[i] === '`') i++;
        continue;
      }
      if (braceDepth > 0) braceDepth--;
      i++;
      continue;
    }
    if (ch === 'i' && stmt.startsWith('import', i)) {
      const prevOk = i === 0 || !isIdPartChar(stmt.charCodeAt(i - 1));
      if (prevOk) {
        const tail = stmt.slice(i);
        const m = IMPORT_TYPE_QUERY.exec(tail);
        if (m) {
          const full = m[0];
          const spec = m[2];
          const member = m[3] ? decodeIdentifierEscapes(m[3]) : null;
          const res = resolveSpec
            ? resolveSpec(filePath, spec)
            : (isRelativeSpec(spec) ? { path: resolveModuleSpec(filePath, spec, fileMap), external: false } : { path: null, external: true });
          let replacement = full;
          if (res.external) {
            const rebased = entryFile ? rebaseExternalSpec(entryFile, filePath, spec) : spec;
            if (rebased !== spec) {
              replacement = member ? `import(${m[1]}${rebased}${m[1]}).${member}` : `import(${m[1]}${rebased}${m[1]})`;
            }
          } else if (member) {
            const target = res.path;
            if (!target) {
              diagnostics.push({
                file: filePath,
                code: 'UNRESOLVED_MODULE',
                severity: 'error',
                message: `Cannot resolve module "${spec}"`,
                start: 0,
                end: 0,
              });
            } else {
              const resolved = resolveExportFn(target, member);
              if (!resolved) {
                diagnostics.push({
                  file: filePath,
                  code: 'UNRESOLVED_EXPORT',
                  severity: 'error',
                  message: `Module "${target}" does not export "${member}"`,
                  start: 0,
                  end: 0,
                });
              } else {
                replacement = resolved.globalName;
              }
            }
          }
          if (replacement !== full) {
            out += stmt.slice(lastCopy, i) + replacement;
            i += full.length;
            lastCopy = i;
            continue;
          }
          i += full.length;
          continue;
        }
      }
    }
    i++;
  }
  return lastCopy === 0 ? stmt : out + stmt.slice(lastCopy);
}

function stripExportPrefix(stmt, keepDeclare) {
  let s = stmt.replace(/^export\s+(?:default\s+)?/, '');
  if (keepDeclare && /^(?:const|let|var|function|class|abstract\s+class|enum|const\s+enum|namespace)\b/.test(s)) {
    s = `declare ${s}`;
  }
  return s;
}

// Match whole specifiers so punctuation inside a quoted ModuleExportName stays in the name.
const MODULE_NAME = String.raw`(?:${IDENTIFIER_SOURCE}|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')`;
function moduleNameValue(token) {
  if (token[0] !== '"' && token[0] !== "'") return decodeIdentifierEscapes(token);
  return token.slice(1, -1).replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[\s\S]))/g,
    (_, braced, fixed, hex, ch) => {
      if (ch === undefined) return String.fromCodePoint(parseInt(braced || fixed || hex, 16));
      if (/[\r\n\u2028\u2029]/.test(ch)) return '';
      return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' })[ch] ?? ch;
    });
}

const RESERVED_WORDS = new Set(('break case catch class const continue debugger default delete do else enum export extends false ' +
  'finally for function if import in instanceof new null return super switch this throw true try typeof var void while ' +
  'with implements interface let package private protected public static yield await').split(' '));

// The local name that holds a namespace exported as `alias`: a string name or a reserved word
// (`export * as class from`) declares nothing.
function namespaceLocalName(alias) {
  return renderModuleName(alias) === alias && !RESERVED_WORDS.has(alias) ? alias : '_ns';
}

// The text of an import or export statement that names a module, with its comments blanked: they are
// trivia anywhere in it (`export /*a*/ * as /*b*/ ns /*c*/ from "./m"`). Other statements stay as written.
function moduleHeaderText(stmt) {
  if (!/^(?:import|export)\b/.test(stmt) || !/\/[/*]/.test(stmt)) return stmt;
  if (!/(?:\bfrom|^import)\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*(?:[\n\r\u2028\u2029]|$))\s*)*["'][^"']*["']\s*;?\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/\s*)*$/.test(stmt)) return stmt;
  if (/^export\s+(?:declare|default)\b/.test(stmt)) return stmt;
  return blankComments(stmt).trim();
}

function renderModuleName(name) {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u.test(name) ? name : JSON.stringify(name);
}

// Comments are trivia anywhere in a specifier list, so each one becomes a space. A quoted name is
// copied as written: `"a/*b"` stays a name. An unclosed comment leaves the list unreadable.
function blankComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return text;
      out += ' ';
      i = end + 2;
    } else if (c === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '\u2028' && text[i] !== '\u2029') i++;
      out += ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function namedSpecifiers(body, isType, from, to, diagnostics, file) {
  const item = new RegExp(String.raw`\s*(?:(type)\s+)?(${MODULE_NAME})(?:\s+as\s+(${MODULE_NAME}))?\s*(?:,|$)`, 'uy');
  const items = [];
  const text = blankComments(body).trim();
  while (item.lastIndex < text.length) {
    const match = item.exec(text);
    if (!match) {
      diagnostics.push({ file, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read named import or export', start: 0, end: 0 });
      break;
    }
    items.push({ isType: isType || !!match[1], [from]: moduleNameValue(match[2]), [to]: moduleNameValue(match[3] ?? match[2]) });
  }
  return items;
}

const IMPORT_TYPE_QUERY = identifierPattern(String.raw`^import\(\s*(["'])([^"']+)\1\s*\)(?:\.(@ID))?`, 'u');
const IMPORT_DEFAULT_AND_NAMED = identifierPattern(String.raw`^import\s+(type\s+)?(@ID)\s*,\s*\{(.*)\}\s*from\s*["']([^"']+)["']\s*;?$`, 'su');
const IMPORT_NAMESPACE = identifierPattern(String.raw`^import\s+(type\s+)?\*\s+as\s+(@ID)\s+from\s*["']([^"']+)["']\s*;?$`, 'su');
const IMPORT_DEFAULT = identifierPattern(String.raw`^import\s+(type\s+)?(@ID)\s+from\s*["']([^"']+)["']\s*;?$`, 'su');
// The exported name of a namespace may be a string: `export * as "x-y" from "./a"`.
const QUOTED_NAME = String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'`;
const EXPORT_STAR_AS = new RegExp(String.raw`^export(?:\s+(type)\s*|\s*)\*\s*as(?:\s+(${IDENTIFIER_SOURCE})\s+|\s*(${QUOTED_NAME})\s*)from\s*["']([^"']+)["']\s*;?$`, 'su');
const EXPORT_DEFAULT_NAME = identifierPattern(String.raw`^export\s+default\s+(@ID)\s*;?$`, 'u');
const DECLARATION_NAME = identifierPattern(String.raw`^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(const|let|var|function|class|interface|type|enum|namespace)\s+(@ID)`, 'u');

function parseDtsModule(filePath, dtsCode, fileMap, diagnostics, resolveSpec, entryFile) {
  const resolveOne = spec => {
    if (resolveSpec) return resolveSpec(filePath, spec);
    if (!isRelativeSpec(spec)) return { path: null, external: true };
    return { path: resolveModuleSpec(filePath, spec, fileMap), external: false };
  };
  const rebaseExt = spec => (entryFile ? rebaseExternalSpec(entryFile, filePath, spec) : spec);
  const stmts = splitDtsStatements(dtsCode);
  // A file without import/export is a script: its declarations are global, not module-local.
  const isScript = !stmts.some(({ text: st }) => /^(?:import|export)\b/.test(st));
  const hasAmbientModule = stmts.some(({ text: st }) => /^(?:declare\s+)?module\s*["']/.test(st));
  const internalSideEffects = []; // { stmt, target }
  const externalImports = []; // { spec, kind: 'named'|'ns'|'default', isType, items?, local? }
  const internalImports = []; // { target, kind, isType, items?, local? }
  const reExports = [];       // { target, kind: 'named'|'star'|'ns', isType, items?, alias? }
  const externalReExports = []; // raw `export ... from "bare"` statements
  const localExports = [];    // { local, exported, isType }
  const decls = [];           // { name, exported, isDefault, raw, kind }
  let hasDefaultExportExpr = null; // e.g. `export default Foo;`

  for (const { text: rawStmt, start } of stmts) {
    const stmt = moduleHeaderText(rawStmt);
    // 0. Side-effect import `import "./x";`: an internal target is inlined into the bundle (the graph
    //    already follows it), so the statement would point at a file the bundle replaces. An external
    //    one stays as written.
    const impSideEffect = /^import\s*(["'])([^"']+)\1\s*;?$/.exec(stmt);
    if (impSideEffect) {
      const r = resolveOne(impSideEffect[2]);
      if (!r.external && r.path) {
        internalSideEffects.push({ stmt, target: r.path });
        continue;
      }
    }

    // 1. import statements
    // 1a. Combined default + named import: `import C, { A } from "..."`
    const impDefNamed = IMPORT_DEFAULT_AND_NAMED.exec(stmt);
    if (impDefNamed) {
      const isType = !!impDefNamed[1];
      const defLocal = decodeIdentifierEscapes(impDefNamed[2]);
      const spec = impDefNamed[4];
      const items = namedSpecifiers(impDefNamed[3], isType, 'imported', 'local', diagnostics, filePath);
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          internalImports.push({ target: res.path, kind: 'default', isType, local: defLocal });
          internalImports.push({ target: res.path, kind: 'named', isType, items });
        }
      } else {
        externalImports.push({ spec: rebaseExt(spec), kind: 'default', isType, local: defLocal });
        externalImports.push({ spec: rebaseExt(spec), kind: 'named', isType, items });
      }
      continue;
    }
    const impNamed = /^import\s+(type\s+)?\{(.*)\}\s*from\s*["']([^"']+)["']\s*;?$/s.exec(stmt);
    if (impNamed) {
      const isType = !!impNamed[1];
      const spec = impNamed[3];
      const items = namedSpecifiers(impNamed[2], isType, 'imported', 'local', diagnostics, filePath);
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          internalImports.push({ target: res.path, kind: 'named', isType, items });
        }
      } else {
        externalImports.push({ spec: rebaseExt(spec), kind: 'named', isType, items });
      }
      continue;
    }
    const impNs = IMPORT_NAMESPACE.exec(stmt);
    if (impNs) {
      const isType = !!impNs[1];
      const local = decodeIdentifierEscapes(impNs[2]);
      const spec = impNs[3];
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          internalImports.push({ target: res.path, kind: 'ns', isType, local });
        }
      } else {
        externalImports.push({ spec: rebaseExt(spec), kind: 'ns', isType, local });
      }
      continue;
    }
    const impDef = IMPORT_DEFAULT.exec(stmt);
    if (impDef) {
      const isType = !!impDef[1];
      const local = decodeIdentifierEscapes(impDef[2]);
      const spec = impDef[3];
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          internalImports.push({ target: res.path, kind: 'default', isType, local });
        }
      } else {
        externalImports.push({ spec: rebaseExt(spec), kind: 'default', isType, local });
      }
      continue;
    }

    // 2. export ... from "..."
    const expStarNs = EXPORT_STAR_AS.exec(stmt);
    if (expStarNs) {
      const isType = !!expStarNs[1];
      const alias = moduleNameValue(expStarNs[2] || expStarNs[3]);
      const spec = expStarNs[4];
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          reExports.push({ target: res.path, kind: 'ns', isType, alias });
        }
      } else {
        externalReExports.push({ kind: 'ns', isType, alias, spec: rebaseExt(spec) });
      }
      continue;
    }
    const expStar = /^export(?:\s+(type)\s*|\s*)\*\s*from\s*["']([^"']+)["']\s*;?$/s.exec(stmt);
    if (expStar) {
      const isType = !!expStar[1];
      const spec = expStar[2];
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          reExports.push({ target: res.path, kind: 'star', isType });
        }
      } else {
        externalReExports.push({ kind: 'star', isType, spec: rebaseExt(spec) });
      }
      continue;
    }
    const expNamedFrom = /^export\s+(type\s+)?\{(.*)\}\s*from\s*["']([^"']+)["']\s*;?$/s.exec(stmt);
    if (expNamedFrom) {
      const isType = !!expNamedFrom[1];
      const spec = expNamedFrom[3];
      const items = namedSpecifiers(expNamedFrom[2], isType, 'imported', 'exported', diagnostics, filePath);
      const res = resolveOne(spec);
      if (!res.external) {
        if (!res.path) {
          diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
        } else {
          reExports.push({ target: res.path, kind: 'named', isType, items });
        }
      } else {
        externalReExports.push({ kind: 'named', isType, spec: rebaseExt(spec), items });
      }
      continue;
    }

    // 3. export { ... }; (local re-export)
    const expLocal = /^export\s+(type\s+)?\{(.*)\}\s*;?$/s.exec(stmt);
    if (expLocal) {
      const isType = !!expLocal[1];
      for (const item of namedSpecifiers(expLocal[2], isType, 'local', 'exported', diagnostics, filePath)) localExports.push(item);
      continue;
    }

    // 4. `export default Identifier;`
    const expDefId = EXPORT_DEFAULT_NAME.exec(stmt);
    if (expDefId) {
      hasDefaultExportExpr = { local: decodeIdentifierEscapes(expDefId[1]), raw: stmt };
      continue;
    }

    // 5. Declaration statement (including `export default interface/class/function ...`)
    const isDefault = /^export\s+default\s+/.test(stmt);
    const isExported = /^export\s+/.test(stmt);
    const declMatch = DECLARATION_NAME.exec(stmt);
    decls.push({
      name: declMatch ? decodeIdentifierEscapes(declMatch[2]) : null,
      exported: isExported,
      isDefault,
      raw: stmt,
      start,
      kind: declMatch ? declMatch[1] : 'other',
    });
  }

  return {
    filePath, externalImports, internalImports, reExports, externalReExports, localExports, decls, hasDefaultExportExpr,
    isScript, hasAmbientModule, internalSideEffects,
  };
}

function discoverGraph(entry, fileMap) {
  const normalizedEntry = fileMap ? normalizeVirtualPath(entry) : toPosix(path.resolve(entry));
  const visited = new Set();
  const order = [];
  const sources = new Map();
  const diagnostics = [];

  function visit(file) {
    if (visited.has(file)) return;
    visited.add(file);
    const raw = readSource(file, fileMap);
    if (raw === undefined) {
      diagnostics.push({
        file,
        code: 'UNRESOLVED_MODULE',
        severity: 'error',
        message: `Cannot read module "${file}"`,
        start: 0,
        end: 0,
      });
      return;
    }
    sources.set(file, raw);
    const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
    const relSpecs = extractRelativeSpecifiers(text);
    for (const spec of relSpecs) {
      const resolved = resolveModuleSpec(file, spec, fileMap);
      if (!resolved) {
        diagnostics.push({
          file,
          code: 'UNRESOLVED_MODULE',
          severity: 'error',
          message: `Cannot resolve relative module "${spec}"`,
          start: 0,
          end: 0,
        });
      } else {
        visit(resolved);
      }
    }
    order.push(file);
  }

  visit(normalizedEntry);
  return { entry: normalizedEntry, order, sources, diagnostics };
}

// A module's references to globals (`Date` in `x: Date`) must still mean the global once all modules
// share one scope, so those names are reserved: a declaration or import of the same name in another
// module is then renamed. The candidates of a module are the names in its declarations, outside
// comments, strings and member accesses (`a.Date`), that the module does not bind at top level and
// that the bundle could give to a declaration or import (or their `$n` variants). With TypeScript
// installed only the candidates that really resolve to a global are kept; without it every candidate
// is reserved, which can only rename more module-local declarations than needed.
// Names that bind rather than refer, so they are not references to globals: after one of these words
// a name is declared (`interface Date`, `namespace N`, `infer T`), and after one of the modifiers a
// member is (`readonly Date: 1`).
const DECLARING_WORDS = new Set(['interface', 'type', 'class', 'enum', 'namespace', 'module', 'function', 'const', 'let', 'var', 'infer']);
const MEMBER_MODIFIERS = new Set(['readonly', 'static', 'public', 'private', 'protected', 'abstract', 'declare', 'get', 'set', 'accessor', 'override']);
const HEADER_MODIFIERS = new Set(['export', 'declare', 'default', 'abstract']);
const TYPE_PARAMETER_MODIFIERS = new Set(['in', 'out', 'const']);

// Splits a declaration into tokens: `{ id: name }`, `{ p: char }` for punctuation, `{ s: true }` for
// a string or the text of a template literal, and `{ n: true }` for a number. Comments are dropped.
// The type expressions inside a template literal's `${...}` are tokens too.
// The length of a well-formed identifier escape (`\uXXXX` or `\u{X...}`) at `text[i]`, or 0.
const IDENTIFIER_ESCAPE_AT = /\\u(?:\{([\da-fA-F]+)\}|[\da-fA-F]{4})/y;
function identifierEscapeLength(text, i) {
  IDENTIFIER_ESCAPE_AT.lastIndex = i;
  const m = IDENTIFIER_ESCAPE_AT.exec(text);
  if (!m) return 0;
  return m[1] !== undefined && parseInt(m[1], 16) > 0x10ffff ? 0 : m[0].length;
}

function tokenizeDeclaration(text) {
  const tokens = [];
  const len = text.length;
  const braces = []; // true for a brace that opened `${` in a template literal
  let i = 0;
  const readTemplate = () => {
    // At the text of a template literal: up to the closing backtick or the next `${`.
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if (c === 96) { i++; return; }
      if (c === 36 && text.charCodeAt(i + 1) === 123) { i += 2; braces.push(true); return; }
      i++;
    }
  };
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
    } else if (c === 47 && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
    } else if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
    } else if (c === 34 || c === 39) {
      i++;
      while (i < len && text.charCodeAt(i) !== c) i += text.charCodeAt(i) === 92 ? 2 : 1;
      i++;
      tokens.push({ s: true });
    } else if (c === 96) {
      i++;
      tokens.push({ s: true });
      readTemplate();
    } else if (c === 125 && braces.length > 0 && braces[braces.length - 1]) {
      braces.pop();
      readTemplate();
    } else if (isIdStartChar(c) || (c === 92 && identifierEscapeLength(text, i) > 0)) {
      // An escape is decoded here, in the identifier it belongs to. Decoding the whole text first
      // would also turn an escaped quote inside a string literal into a quote.
      let j = i;
      let escaped = false;
      while (j < len) {
        const cj = text.charCodeAt(j);
        if (isIdPartChar(cj)) { j++; continue; }
        const skip = cj === 92 ? identifierEscapeLength(text, j) : 0;
        if (skip === 0) break;
        escaped = true;
        j += skip;
      }
      const word = text.slice(i, j);
      tokens.push({ id: escaped ? decodeIdentifierEscapes(word) : word });
      i = j;
    } else if (c >= 48 && c <= 57) {
      // A digit run is read whole, so `1e5` holds no identifier `e5`.
      i++;
      while (i < len && isIdPartChar(text.charCodeAt(i))) i++;
      tokens.push({ n: true });
    } else {
      if (c === 123) braces.push(false);
      else if (c === 125) braces.pop();
      tokens.push({ p: c });
      i++;
    }
  }
  return tokens;
}

// Reports whether the name at token `index` is bound inside the declaration, so it is no reference to
// a global: a type parameter of the header binds in the whole text (`type T<Date> = Date[]`), and a
// declaration directly inside the body of a namespace or ambient module binds in that body
// (`namespace N { type Date = 1; namespace M { type A = Date } }`). `declare global { ... }` binds
// nothing here: what it declares is global.
function declarationLocals(tokens) {
  const header = new Set();
  let i = 0;
  while (i < tokens.length && HEADER_MODIFIERS.has(tokens[i].id)) i++;
  const kind = tokens[i]?.id;
  if ((kind === 'type' || kind === 'interface' || kind === 'class' || kind === 'function') && tokens[i + 1]?.id && tokens[i + 2]?.p === 60) {
    let angle = 0;
    let other = 0;
    for (let j = i + 2; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.p === 60) angle++;
      else if (t.p === 62 && tokens[j - 1].p !== 61) { if (--angle === 0) break; }
      else if (t.p === 40 || t.p === 91 || t.p === 123) other++;
      else if (t.p === 41 || t.p === 93 || t.p === 125) other--;
      else if (t.id && angle === 1 && other === 0) {
        let k = j - 1;
        while (tokens[k].id && TYPE_PARAMETER_MODIFIERS.has(tokens[k].id)) k--;
        if (tokens[k].p === 60 || tokens[k].p === 44) {
          if (TYPE_PARAMETER_MODIFIERS.has(t.id) && tokens[j + 1]?.id) continue;
          header.add(t.id);
        }
      }
    }
  }
  // Namespace bodies: [start, end, names] for each.
  const bodies = [];
  const frames = [];
  let namespaceHeader = false;
  for (let j = 0; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.p === 123) {
      frames.push({ start: j, names: namespaceHeader ? new Set() : null });
      namespaceHeader = false;
    } else if (t.p === 125) {
      const frame = frames.pop();
      if (frame && frame.names) bodies.push([frame.start, j, frame.names]);
    } else if (t.p === 59) {
      namespaceHeader = false;
    } else if ((t.id === 'namespace' || t.id === 'module') && tokens[j - 1]?.p !== 46 && (tokens[j + 1]?.id || tokens[j + 1]?.s)) {
      namespaceHeader = true;
    }
    const names = frames.length > 0 ? frames[frames.length - 1].names : null;
    if (names && t.id && tokens[j + 1]?.id && tokens[j - 1]?.p !== 46) {
      if (t.id !== 'infer' && DECLARING_WORDS.has(t.id)) names.add(tokens[j + 1].id);
      else if (t.id === 'import' && tokens[j + 2]?.p === 61) names.add(tokens[j + 1].id);
    }
  }
  return (name, index) => header.has(name) || bodies.some(([s, e, names]) => s < index && index < e && names.has(name));
}

// Calls `visit(name)` for each identifier outside comments and string literals that may refer to a
// binding outside the declaration. Skipped are member names after `.` (`...Date`, a spread in a tuple
// type, is a reference), names declared after DECLARING_WORDS, the names in `declarationLocals`, and
// keys: a name after `{`, `;`, `,` or `(` (or after a modifier there) followed by `:` or `?:` names a
// property or parameter, and one after `{` or `;` followed by `(` or `<` names a method. A conditional
// type's `? X :` is not a key: `?` precedes X. Escapes must be decoded.
function scanReferenceNames(text, visit) {
  const tokens = tokenizeDeclaration(text);
  const isLocal = declarationLocals(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i].id;
    if (!name || isLocal(name, i)) continue;
    const prev = tokens[i - 1] || {};
    const beforePrev = tokens[i - 2] || {};
    if (prev.p === 46 && beforePrev.p !== 46) continue;
    if (prev.id && DECLARING_WORDS.has(prev.id)) continue;
    const atKeyStart = prev.p === 123 || prev.p === 59;
    const afterModifier = prev.id && MEMBER_MODIFIERS.has(prev.id) &&
      (beforePrev.p === 123 || beforePrev.p === 59 || beforePrev.p === 44 || beforePrev.p === 40);
    if (atKeyStart || afterModifier || prev.p === 44 || prev.p === 40) {
      let next = tokens[i + 1] || {};
      if (next.p === 63) next = tokens[i + 2] || {};
      if (next.p === 58) continue;
      if ((atKeyStart || afterModifier) && (next.p === 40 || next.p === 60)) continue;
    }
    visit(name);
  }
}

function reserveGlobalReferences(files, modules, dtsByFile, usedGlobalNames, bindCache) {
  const allocatable = new Set(['_default']);
  const topLevel = new Map();
  for (const [file, mod] of modules) {
    const names = new Set();
    for (const d of mod.decls) if (d.name) names.add(d.name);
    for (const list of [mod.externalImports, mod.internalImports]) {
      for (const imp of list) {
        if (imp.kind === 'named') for (const it of imp.items) names.add(it.local);
        else names.add(imp.local);
      }
    }
    for (const name of names) allocatable.add(name);
    for (const re of mod.reExports) if (re.kind === 'ns') allocatable.add(namespaceLocalName(re.alias));
    topLevel.set(file, names);
  }
  const isCandidate = name => {
    if (allocatable.has(name)) return true;
    if (!name.includes('$')) return false;
    const numbered = /^(.+)\$\d+$/.exec(name);
    return !!numbered && allocatable.has(numbered[1]);
  };
  for (const file of files) {
    const own = topLevel.get(file);
    let mentioned = null;
    for (const d of modules.get(file).decls) {
      scanReferenceNames(d.raw, name => {
        if (!own.has(name) && isCandidate(name)) (mentioned ||= new Set()).add(name);
      });
    }
    if (!mentioned) continue;
    const found = globalReferences(dtsByFile.get(file), name => mentioned.has(name), bindCache) ?? mentioned;
    for (const name of found) usedGlobalNames.add(name);
  }
}

function assembleBundle(entry, order, dtsByFile, fileMap, resolveSpec) {
  const diagnostics = [];
  const modules = new Map();
  for (const file of order) {
    modules.set(file, parseDtsModule(file, dtsByFile.get(file), fileMap, diagnostics, resolveSpec, entry));
  }
  if (diagnostics.length > 0) return { code: null, diagnostics };

  const usedGlobalNames = new Set();
  const allocateName = preferred => {
    if (!usedGlobalNames.has(preferred)) {
      usedGlobalNames.add(preferred);
      return preferred;
    }
    let idx = 1;
    while (usedGlobalNames.has(`${preferred}$${idx}`)) idx++;
    const chosen = `${preferred}$${idx}`;
    usedGlobalNames.add(chosen);
    return chosen;
  };

  const symbolGlobalName = new Map(); // `${file}#${declName}` -> globalName
  const defaultGlobalName = new Map(); // file -> globalName
  const moduleRenameMap = new Map();  // file -> Map<localName, globalName>
  for (const file of order) moduleRenameMap.set(file, new Map());

  // 0. A script inlined into a module bundle keeps its declarations global (`declare global`). Inside
  //    `declare global` a name still resolves through the bundle's module scope first, so every name
  //    the script declares or mentions is reserved before anything else is named: a module-level
  //    declaration of the same name is renamed and can no longer capture the script's references.
  const entryIsModule = !modules.get(entry).isScript;
  const isGlobalScript = file => file !== entry && entryIsModule && modules.get(file).isScript && !modules.get(file).hasAmbientModule;
  const ANY_IDENTIFIER = /[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/gu;
  for (const file of order) {
    if (!isGlobalScript(file)) continue;
    for (const d of modules.get(file).decls) {
      if (d.name) usedGlobalNames.add(d.name);
      for (const m of decodeIdentifierEscapes(d.raw).matchAll(ANY_IDENTIFIER)) usedGlobalNames.add(m[0]);
    }
  }
  const bindCache = new Map();
  reserveGlobalReferences(order.filter(file => !isGlobalScript(file)), modules, dtsByFile, usedGlobalNames, bindCache);

  // 1. Allocate globally unique names for external imports (preventing collisions across packages).
  // Key: `${spec}\0${kind}\0${imported}` -> { spec, kind, imported, globalLocal, isType }
  const extBindings = new Map();
  for (const file of order) {
    const mod = modules.get(file);
    const rmap = moduleRenameMap.get(file);
    for (const imp of mod.externalImports) {
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          const key = `${imp.spec}\0named\0${it.imported}`;
          let entryRec = extBindings.get(key);
          if (!entryRec) {
            const gname = allocateName(it.local);
            entryRec = { spec: imp.spec, kind: 'named', imported: it.imported, globalLocal: gname, isType: imp.isType || it.isType };
            extBindings.set(key, entryRec);
          } else if (!(imp.isType || it.isType)) {
            entryRec.isType = false;
          }
          if (entryRec.globalLocal !== it.local) {
            rmap.set(it.local, entryRec.globalLocal);
          }
        }
      } else {
        const key = `${imp.spec}\0${imp.kind}\0*`;
        let entryRec = extBindings.get(key);
        if (!entryRec) {
          const gname = allocateName(imp.local);
          entryRec = { spec: imp.spec, kind: imp.kind, imported: '*', globalLocal: gname, isType: imp.isType };
          extBindings.set(key, entryRec);
        } else if (!imp.isType) {
          entryRec.isType = false;
        }
        if (entryRec.globalLocal !== imp.local) {
          rmap.set(imp.local, entryRec.globalLocal);
        }
      }
    }
  }

  // 2. Allocate globally unique names for all module declarations (entry gets name priority).
  //    A script inlined into a module bundle keeps its declarations global (`declare global`), so their
  //    names are reserved first and never renamed; a module declaration of the same name then shadows
  //    the global one, exactly as it did in its own file.
  const declOriginByGlobal = new Map(); // globalName -> { file, name } for inline-exported declarations
  const allocOrder = [entry, ...order.filter(f => f !== entry)];
  for (const file of allocOrder) {
    if (isGlobalScript(file)) continue;
    const mod = modules.get(file);
    const rmap = moduleRenameMap.get(file);
    for (const d of mod.decls) {
      if (d.name) {
        // Declarations that merge (interfaces, namespaces, enums, overloads) share one name.
        const known = symbolGlobalName.get(`${file}#${d.name}`);
        if (known !== undefined) {
          if (d.exported && !declOriginByGlobal.has(known)) {
            declOriginByGlobal.set(known, { file, name: d.isDefault ? 'default' : d.name });
          }
          continue;
        }
        const gname = allocateName(d.name);
        symbolGlobalName.set(`${file}#${d.name}`, gname);
        if (d.exported) declOriginByGlobal.set(gname, { file, name: d.isDefault ? 'default' : d.name });
        if (gname !== d.name) rmap.set(d.name, gname);
        if (d.isDefault) defaultGlobalName.set(file, gname);
      } else if (d.isDefault) {
        const gname = allocateName('_default');
        d.syntheticName = gname;
        if (d.exported) declOriginByGlobal.set(gname, { file, name: 'default' });
        defaultGlobalName.set(file, gname);
      }
    }
  }

  // 3. Resolve exports recursively through declarations, localExports, internalImports, and reExports.
  const checkingExtStar = new Set();
  const resolveExportTarget = (file, exportName, seen = new Set()) => {
    const visitKey = `${file}#${exportName}`;
    if (seen.has(visitKey)) return null;
    seen.add(visitKey);
    const mod = modules.get(file);
    if (!mod) return null;

    if (exportName === 'default') {
      if (defaultGlobalName.has(file)) {
        return { globalName: defaultGlobalName.get(file), typeOnly: false };
      }
      if (mod.hasDefaultExportExpr) {
        const loc = mod.hasDefaultExportExpr.local;
        if (symbolGlobalName.has(`${file}#${loc}`)) {
          return { globalName: symbolGlobalName.get(`${file}#${loc}`), typeOnly: false };
        }
        for (const imp of mod.internalImports) {
          if (imp.kind === 'named') {
            for (const it of imp.items) {
              if (it.local === loc) {
                const t = resolveExportTarget(imp.target, it.imported, seen);
                if (t) return { globalName: t.globalName, typeOnly: t.typeOnly || imp.isType || it.isType };
              }
            }
          } else if (imp.kind === 'default' && imp.local === loc) {
            const t = resolveExportTarget(imp.target, 'default', seen);
            if (t) return { globalName: t.globalName, typeOnly: t.typeOnly || imp.isType };
          }
        }
      }
    }

    if (symbolGlobalName.has(visitKey)) {
      // Merged declarations (`interface A` and `const A`): a value when any of them is one.
      const decls = mod.decls.filter(d => d.name === exportName && d.exported);
      if (decls.length > 0) {
        return { globalName: symbolGlobalName.get(visitKey), typeOnly: decls.every(d => d.kind === 'type' || d.kind === 'interface') };
      }
    }

    for (const le of mod.localExports) {
      if (le.exported === exportName) {
        if (symbolGlobalName.has(`${file}#${le.local}`)) {
          return { globalName: symbolGlobalName.get(`${file}#${le.local}`), typeOnly: le.isType };
        }
        // Check if `le.local` came from an internal import in the same module.
        for (const imp of mod.internalImports) {
          if (imp.kind === 'named') {
            for (const it of imp.items) {
              if (it.local === le.local) {
                const t = resolveExportTarget(imp.target, it.imported, seen);
                if (t) return { globalName: t.globalName, typeOnly: t.typeOnly || le.isType || imp.isType || it.isType };
              }
            }
          } else if (imp.kind === 'default' && imp.local === le.local) {
            const t = resolveExportTarget(imp.target, 'default', seen);
            if (t) return { globalName: t.globalName, typeOnly: t.typeOnly || le.isType || imp.isType };
          }
        }
      }
    }

    let deferredNs = null;
    for (const re of mod.reExports) {
      if (re.kind === 'named') {
        for (const it of re.items) {
          if (it.exported === exportName) {
            const t = resolveExportTarget(re.target, it.imported, seen);
            if (t) return { globalName: t.globalName, typeOnly: t.typeOnly || re.isType || it.isType };
          }
        }
      } else if (re.kind === 'star' && exportName !== 'default') {
        const t = resolveExportTarget(re.target, exportName, seen);
        if (t) return { globalName: t.globalName, typeOnly: t.typeOnly || re.isType };
      } else if (re.kind === 'ns' && re.alias === exportName && file !== entry) {
        // `export * as inner from "./a"` read from another module: the namespace is declared once.
        if (hasUnresolvedExternalStar(re.target)) {
          if (!deferredNs) deferredNs = re;
        } else {
          return { globalName: internalNamespaceName(re.target, re.alias, re.isType), typeOnly: re.isType };
        }
      }
    }
    if (deferredNs && !checkingExtStar.has(visitKey)) {
      checkingExtStar.add(visitKey);
      const hasExt = mod.reExports.some(re => re.kind === 'star' && resolveExternalNamedExport(re.target, exportName));
      checkingExtStar.delete(visitKey);
      if (!hasExt) {
        return { globalName: internalNamespaceName(deferredNs.target, deferredNs.alias, deferredNs.isType), typeOnly: deferredNs.isType };
      }
    }
    return null;
  };

  // Collect all exported bindings of any module (for `export *` and `export * as ns` / `import * as ns`).
  const collectModuleExports = (file, seen = new Set()) => {
    const out = new Map(); // exportedName -> { globalName, typeOnly }
    if (seen.has(file)) return out;
    seen.add(file);
    const mod = modules.get(file);
    if (!mod) return out;
    for (const d of mod.decls) {
      if (d.exported && !d.isDefault && d.name) {
        // Merged declarations (`const A` and `interface A`): a value when any of them is one.
        const prev = out.get(d.name);
        out.set(d.name, {
          globalName: symbolGlobalName.get(`${file}#${d.name}`),
          typeOnly: (d.kind === 'type' || d.kind === 'interface') && (!prev || prev.typeOnly),
        });
      }
    }
    for (const le of mod.localExports) {
      if (le.exported === 'default') continue;
      const t = resolveExportTarget(file, le.exported);
      if (t) out.set(le.exported, t);
    }
    const deferredNs = [];
    for (const re of mod.reExports) {
      if (re.kind === 'named') {
        for (const it of re.items) {
          if (it.exported === 'default') continue;
          const t = resolveExportTarget(re.target, it.imported);
          if (t) out.set(it.exported, { globalName: t.globalName, typeOnly: t.typeOnly || re.isType || it.isType });
        }
      } else if (re.kind === 'star') {
        for (const [name, rec] of collectModuleExports(re.target, seen).entries()) {
          if (name === 'default') continue;
          const nextTypeOnly = rec.typeOnly || re.isType;
          const prev = out.get(name);
          if (!prev) out.set(name, { globalName: rec.globalName, typeOnly: nextTypeOnly });
          else if (prev.typeOnly && !nextTypeOnly) prev.typeOnly = false;
        }
      } else if (re.kind === 'ns' && re.alias !== 'default' && file !== entry) {
        if (hasUnresolvedExternalStar(re.target)) {
          deferredNs.push(re);
        } else {
          out.set(re.alias, { globalName: internalNamespaceName(re.target, re.alias, re.isType), typeOnly: re.isType });
        }
      }
    }
    for (const re of deferredNs) {
      if (!out.has(re.alias) && !mod.reExports.some(s => s.kind === 'star' && resolveExternalNamedExport(s.target, re.alias))) {
        out.set(re.alias, { globalName: internalNamespaceName(re.target, re.alias, re.isType), typeOnly: re.isType });
      }
    }
    return out;
  };

  // One rule at every module on the way: what a module names itself comes before what its stars bring, and
  // among stars a value comes before a type. A result is `{ internal }` (a name declared in the bundle) or
  // `{ ext }` (a name of an external module), with `typeOnly`.
  const memberMemo = new Map();
  let memberCuts = 0;
  const internalAt = (f, name) => {
    const t = resolveExportTarget(f, name);
    return t ? { internal: t.globalName, typeOnly: t.typeOnly } : null;
  };
  // True when `file` (or an internal `export *` behind it) contains an opaque external `export *`.
  // A synthesized `declare namespace` cannot represent those unknown members, so sibling stars are tried first.
  const hasUnresolvedExternalStar = (file, seen = new Set()) => {
    if (seen.has(file)) return false;
    seen.add(file);
    const mod = modules.get(file);
    if (!mod) return false;
    if (mod.externalReExports.some(ext => ext.kind === 'star')) return true;
    for (const re of mod.reExports) {
      if (re.kind === 'star' && hasUnresolvedExternalStar(re.target, seen)) return true;
    }
    return false;
  };
  // True iff `getExportsOfModule(startFile).get(target.escapedName) === target` in TypeScript:
  // `startFile` exports `origin` directly from its inline `export` declaration without stepping through an alias.
  const exportsDirectDecl = (startFile, origin) => {
    if (!origin) return false;
    if (origin.name === 'default') {
      const m = modules.get(startFile);
      return !!(startFile === origin.file && m && m.decls.some(d => d.exported && d.isDefault));
    }
    const seen = new Set();
    const visit = (f) => {
      if (seen.has(f)) return 'none';
      seen.add(f);
      const m = modules.get(f);
      if (!m) return 'none';
      for (const ext of m.externalReExports) {
        if (ext.kind === 'named' && ext.items.some(i => i.exported === origin.name)) return 'other';
        if (ext.kind === 'ns' && ext.alias === origin.name) return 'other';
      }
      if (m.localExports.some(le => le.exported === origin.name)) return 'other';
      if (m.decls.some(d => d.exported && !d.isDefault && d.name === origin.name)) {
        return f === origin.file ? 'direct' : 'other';
      }
      for (const re of m.reExports) {
        if (re.kind === 'named' && re.items.some(i => i.exported === origin.name)) return 'other';
        if (re.kind === 'ns' && re.alias === origin.name) return 'other';
      }
      let starRes = 'none';
      for (const re of m.reExports) {
        if (re.kind !== 'star') continue;
        const sub = visit(re.target);
        if (starRes === 'none' && sub !== 'none') starRes = sub;
      }
      return starRes;
    };
    return visit(startFile) === 'direct';
  };
  // An explicit `export type { X }` / `import type`: the name is a type for good (`viaTypeStar` is dropped).
  const withType = (r, isType) => (r && isType && (!r.typeOnly || r.viaTypeStar)
    ? { ...r, typeOnly: true, viaTypeStar: false, inTypeStarMap: false, typeStarLocksValue: false }
    : r);
  const clearTypeStarMap = (r) => (r && r.inTypeStarMap ? { ...r, inTypeStarMap: false } : r);
  const viaLocal = (r) => (r && r.ext && !r.viaLocalExport ? { ...r, viaLocalExport: true } : r);
  // `undefined` when the module does not name `name` itself; `null` when it does and nothing stands behind it.
  const explicitIn = (f, name, path) => {
    const mod = modules.get(f);
    if (!mod) return null;
    for (const ext of mod.externalReExports) {
      if (ext.kind === 'named') {
        const it = ext.items.find(i => i.exported === name);
        if (it) return { ext: { kind: 'named', spec: ext.spec, imported: it.imported }, typeOnly: !!(ext.isType || it.isType) };
      } else if (ext.kind === 'ns' && ext.alias === name) {
        return { ext: { kind: 'ns', spec: ext.spec }, typeOnly: !!ext.isType };
      }
    }
    for (const le of mod.localExports) {
      if (le.exported !== name) continue;
      // `import { x as t } from "lib"; export { t as y };`
      for (const imp of mod.externalImports) {
        const item = imp.kind === 'named' ? imp.items.find(it => it.local === le.local) : (imp.local === le.local ? imp : null);
        if (item) {
          return {
            ext: { kind: imp.kind, spec: imp.spec, imported: item.imported, viaImport: true },
            typeOnly: !!(imp.isType || item.isType || le.isType),
            viaLocalExport: true,
          };
        }
      }
      for (const imp of mod.internalImports) {
        if (imp.kind === 'named') {
          const it = imp.items.find(i => i.local === le.local);
          if (it) return clearTypeStarMap(viaLocal(withType(resolveMember(imp.target, it.imported, path), le.isType || imp.isType || it.isType)));
        } else if (imp.kind === 'default' && imp.local === le.local) {
          return clearTypeStarMap(viaLocal(withType(resolveMember(imp.target, 'default', path), le.isType || imp.isType)));
        } else if (imp.kind === 'ns' && imp.local === le.local) {
          // `import * as n from "./b"; export { n as b };`
          if (hasUnresolvedExternalStar(imp.target)) {
            return { incompleteNs: () => ({ internal: importedNamespaceName(imp.target, imp.local, imp.isType), typeOnly: !!(le.isType || imp.isType) }) };
          }
          return { internal: importedNamespaceName(imp.target, imp.local, imp.isType), typeOnly: !!(le.isType || imp.isType) };
        }
      }
      return internalAt(f, name);
    }
    if (mod.decls.some(d => d.exported && !d.isDefault && d.name === name)) return internalAt(f, name);
    for (const re of mod.reExports) {
      if (re.kind === 'named') {
        const it = re.items.find(i => i.exported === name);
        if (it) return clearTypeStarMap(withType(resolveMember(re.target, it.imported, path), re.isType || it.isType));
      } else if (re.kind === 'ns' && re.alias === name) {
        if (hasUnresolvedExternalStar(re.target)) {
          return { incompleteNs: () => internalAt(f, name) };
        }
        return internalAt(f, name);
      }
    }
    if (name === 'default') return internalAt(f, name);
    return undefined;
  };
  // External modules are opaque: two external bindings (even from different specifiers, via re-exports)
  // may refer to the same declaration, whereas internal bindings have distinct global names (and synthesized
  // internal namespaces are identified by their target module, not their allocated alias).
  const nsTargetByGlobal = new Map();
  const memberIdentity = (r) => {
    if (r.internal === undefined) return 'e';
    const nsTarget = nsTargetByGlobal.get(r.internal);
    return nsTarget !== undefined ? `ns\0${nsTarget}` : `i\0${r.internal}`;
  };
  const resolveMember = (f, name, path) => {
    const key = `${f}\0${name}`;
    if (memberMemo.has(key)) return memberMemo.get(key);
    if (path.has(key)) { memberCuts++; return null; }
    path.add(key);
    const cutsBefore = memberCuts;
    let result = explicitIn(f, name, path);
    let fallbackNs = null;
    if (result && result.incompleteNs) {
      fallbackNs = result.incompleteNs;
      result = undefined;
    }
    if (result === undefined) {
      result = null;
      const mod = modules.get(f);
      if (mod && name !== 'default') {
        for (const re of mod.reExports) {
          if (re.kind !== 'star') continue;
          const found = resolveMember(re.target, name, path);
          if (!found) continue;
          // `export type *` hides the value without making the name a type for good.
          let hit = found;
          if (re.isType) {
            const locks = found.internal !== undefined && exportsDirectDecl(re.target, declOriginByGlobal.get(found.internal));
            if (!found.typeOnly) {
              hit = { ...found, typeOnly: true, viaTypeStar: true, inTypeStarMap: true, typeStarLocksValue: locks };
            } else if (found.viaTypeStar && (!found.inTypeStarMap || found.typeStarLocksValue !== locks)) {
              hit = { ...found, inTypeStarMap: true, typeStarLocksValue: locks };
            }
          }
          // The first star that brings the name decides, as in TypeScript. A later star changes only how the
          // same binding is seen: a value where `export type *` alone hid it. A name that its own module
          // exports as a type (`export type { X }`) stays a type.
          if (!result) {
            result = hit;
          } else if (result.viaTypeStar && result.typeOnly && !hit.typeOnly && memberIdentity(result) === memberIdentity(hit)) {
            result = { ...result, typeOnly: false, viaTypeStar: false, inTypeStarMap: false, typeStarLocksValue: false, viaLocalExport: !!(result.viaLocalExport && hit.viaLocalExport) };
          } else if (result.inTypeStarMap && !hit.inTypeStarMap && memberIdentity(result) === memberIdentity(hit)) {
            result = { ...result, inTypeStarMap: false };
          } else if (result.viaLocalExport && hit.ext && !hit.viaLocalExport) {
            result = { ...result, viaLocalExport: false };
          }
          if (!result.typeOnly && !result.viaLocalExport) break;
        }
      }
      if (!result && fallbackNs) result = fallbackNs();
    }
    path.delete(key);
    // A result that a cycle cut short depends on where the walk started.
    if (memberCuts === cutsBefore) memberMemo.set(key, result);
    return result;
  };
  // Every name that `file` may export through what it and the modules behind its stars name themselves.
  const memberNames = (file) => {
    const names = new Set();
    const gathered = new Set();
    const gather = (f) => {
      if (gathered.has(f)) return;
      gathered.add(f);
      const mod = modules.get(f);
      if (!mod) return;
      const add = (name) => { if (name !== 'default' || f === file) names.add(name); };
      for (const d of mod.decls) if (d.exported && !d.isDefault && d.name) add(d.name);
      for (const ext of mod.externalReExports) {
        if (ext.kind === 'named') for (const it of ext.items) add(it.exported);
        else if (ext.kind === 'ns') add(ext.alias);
      }
      for (const le of mod.localExports) add(le.exported);
      for (const re of mod.reExports) {
        if (re.kind === 'named') for (const it of re.items) add(it.exported);
        else if (re.kind === 'ns') add(re.alias);
        else if (re.kind === 'star') gather(re.target);
      }
    };
    gather(file);
    return names;
  };

  // Helper to resolve external named/ns re-exports relayed through internal modules.
  const resolveExternalNamedExport = (targetFile, exportedName) => {
    const r = resolveMember(targetFile, exportedName, new Set());
    if (!r || !r.ext) return null;
    if (r.ext.kind === 'ns') return { kind: 'ns', spec: r.ext.spec, isType: r.typeOnly };
    return { spec: r.ext.spec, imported: r.ext.kind === 'default' ? 'default' : r.ext.imported, isType: r.typeOnly };
  };

  // 4. Synthesize namespace wrappers for internal `import * as D from "./d"` and `export * as M from "./a"`.
  const internalNamespaces = []; // { globalName, targetFile, exported: boolean, exportAlias?: string, typeOnly: boolean }
  const nsGlobalForTarget = new Map(); // `${targetFile}\0${preferred}` -> globalName
  // The name of the namespace that holds the exports of `targetFile` for a module that re-exports it as
  // `alias` (`export * as alias from`), declared on first use.
  // The namespace that `import * as local from "./target"` names: one for the import and for an export of it.
  function importedNamespaceName(targetFile, local, typeOnly) {
    const key = `${targetFile}\0${local}`;
    let gns = nsGlobalForTarget.get(key);
    if (!gns) {
      gns = allocateName(local);
      nsGlobalForTarget.set(key, gns);
      nsTargetByGlobal.set(gns, targetFile);
      internalNamespaces.push({ globalName: gns, targetFile, exported: false, typeOnly });
    }
    return gns;
  }
  const internalNamespaceName = (targetFile, alias, typeOnly) => {
    const key = `${targetFile}\0${alias}\0re`;
    let gns = nsGlobalForTarget.get(key);
    if (!gns) {
      gns = allocateName(namespaceLocalName(alias));
      nsGlobalForTarget.set(key, gns);
      nsTargetByGlobal.set(gns, targetFile);
      internalNamespaces.push({ globalName: gns, targetFile, exported: false, typeOnly });
    }
    return gns;
  };

  for (const file of order) {
    const mod = modules.get(file);
    const rmap = moduleRenameMap.get(file);
    for (const imp of mod.internalImports) {
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          const t = resolveExportTarget(imp.target, it.imported);
          if (t) {
            if (t.globalName !== it.local) {
              rmap.set(it.local, t.globalName);
            }
            continue;
          }
          const extT = resolveExternalNamedExport(imp.target, it.imported);
          if (extT && extT.kind !== 'ns') {
            const isType = imp.isType || it.isType || extT.isType;
            const key = `${extT.spec}\0named\0${extT.imported}`;
            let rec = extBindings.get(key);
            if (!rec) {
              const globalLocal = allocateName(it.local);
              rec = { spec: extT.spec, kind: 'named', imported: extT.imported, globalLocal, isType };
              extBindings.set(key, rec);
            } else if (!isType) {
              rec.isType = false;
            }
            if (rec.globalLocal !== it.local) {
              rmap.set(it.local, rec.globalLocal);
            }
            continue;
          }
          diagnostics.push({
            file,
            code: 'UNRESOLVED_EXPORT',
            severity: 'error',
            message: `Module "${imp.target}" does not export "${it.imported}"`,
            start: 0,
            end: 0,
          });
        }
      } else if (imp.kind === 'default') {
        const t = resolveExportTarget(imp.target, 'default');
        if (!t) {
          diagnostics.push({
            file,
            code: 'UNRESOLVED_EXPORT',
            severity: 'error',
            message: `Module "${imp.target}" has no default export`,
            start: 0,
            end: 0,
          });
        } else if (t.globalName !== imp.local) {
          rmap.set(imp.local, t.globalName);
        }
      } else if (imp.kind === 'ns') {
        const gns = importedNamespaceName(imp.target, imp.local, imp.isType);
        if (gns !== imp.local) rmap.set(imp.local, gns);
      }
    }
  }

  if (diagnostics.length > 0) return { code: null, diagnostics };

  // 5. Determine public exports of the entry module.
  const entryMod = modules.get(entry);
  const entryPublicExports = new Map(); // exportedName -> { globalName, typeOnly }
  // Structured external re-export aggregators (merge value vs type-only across diamond paths to prevent TS2300).
  const extNamedReExports = new Map(); // `${spec}\0${exported}` -> { spec, imported, exported, isType }
  const extStarReExports = new Map(); // spec -> { spec, isType }
  const extNsReExports = new Map(); // `${spec}\0${alias}` -> { spec, alias, isType }
  const seenInternalNsAliases = new Set();

  const addExtNamed = (spec, imported, exported, isType) => {
    const k = `${spec}\0${exported}`;
    const prev = extNamedReExports.get(k);
    if (!prev) {
      extNamedReExports.set(k, { spec, imported, exported, isType });
    } else if (!isType) {
      // Value export supersedes type-only export for the same symbol in diamond graphs.
      prev.isType = false;
    }
  };
  const addExtStar = (spec, isType) => {
    const prev = extStarReExports.get(spec);
    if (!prev) extStarReExports.set(spec, { spec, isType });
    else if (!isType) prev.isType = false;
  };
  const addExtNs = (spec, alias, isType) => {
    const k = `${spec}\0${alias}`;
    const prev = extNsReExports.get(k);
    if (!prev) extNsReExports.set(k, { spec, alias, isType });
    else if (!isType) prev.isType = false;
  };

  const ingestExternalReExport = (rec, forceTypeOnly, excludeDefault) => {
    const typeFlag = rec.isType || forceTypeOnly;
    if (rec.kind === 'star') {
      addExtStar(rec.spec, typeFlag);
      return;
    }
    if (rec.kind === 'ns') {
      if (excludeDefault && rec.alias === 'default') return;
      addExtNs(rec.spec, rec.alias, typeFlag);
      return;
    }
    for (const it of rec.items) {
      if (excludeDefault && it.exported === 'default') continue;
      addExtNamed(rec.spec, it.imported, it.exported, typeFlag || it.isType);
    }
  };

  for (const extRec of entryMod.externalReExports) {
    ingestExternalReExport(extRec, false, false);
  }

  for (const d of entryMod.decls) {
    if (d.exported && !d.isDefault && d.name) {
      const prev = entryPublicExports.get(d.name);
      entryPublicExports.set(d.name, {
        globalName: symbolGlobalName.get(`${entry}#${d.name}`),
        typeOnly: (d.kind === 'type' || d.kind === 'interface') && (!prev || prev.typeOnly),
      });
    }
  }
  for (const le of entryMod.localExports) {
    const t = resolveExportTarget(entry, le.exported);
    if (!t) {
      diagnostics.push({ file: entry, code: 'UNRESOLVED_EXPORT', severity: 'error', message: `Cannot resolve export "${le.local}"`, start: 0, end: 0 });
    } else {
      entryPublicExports.set(le.exported, t);
    }
  }
  for (const re of entryMod.reExports) {
    if (re.kind === 'named') {
      for (const it of re.items) {
        const extTarget = resolveExternalNamedExport(re.target, it.imported);
        const t = extTarget ? null : resolveExportTarget(re.target, it.imported);
        if (t) {
          entryPublicExports.set(it.exported, { globalName: t.globalName, typeOnly: t.typeOnly || re.isType || it.isType });
          continue;
        }
        if (extTarget) {
          const forceType = extTarget.isType || re.isType || it.isType;
          if (extTarget.kind === 'ns') {
            addExtNs(extTarget.spec, it.exported, forceType);
          } else {
            addExtNamed(extTarget.spec, extTarget.imported, it.exported, forceType);
          }
          continue;
        }
        diagnostics.push({ file: entry, code: 'UNRESOLVED_EXPORT', severity: 'error', message: `Module "${re.target}" does not export "${it.imported}"`, start: 0, end: 0 });
      }
    } else if (re.kind === 'star') {
      for (const [name, rec] of collectModuleExports(re.target).entries()) {
        if (name === 'default') continue;
        const nextTypeOnly = rec.typeOnly || re.isType;
        const prev = entryPublicExports.get(name);
        if (!prev) {
          entryPublicExports.set(name, { globalName: rec.globalName, typeOnly: nextTypeOnly });
        } else if (prev.typeOnly && !nextTypeOnly) {
          prev.typeOnly = false;
        }
      }
      // Recursively propagate external re-exports, relayed named external re-exports,
      // and internal `export * as ns` along `export *` chains.
      const collectStarExternalReExports = (targetFile, inheritedTypeOnly, seen) => {
        const visitKey = `${targetFile}\x00${inheritedTypeOnly ? 1 : 0}`;
        if (seen.has(visitKey)) return;
        seen.add(visitKey);
        const subMod = modules.get(targetFile);
        if (!subMod) return;
        for (const extRec of subMod.externalReExports) {
          ingestExternalReExport(extRec, inheritedTypeOnly, true);
        }
        for (const subRe of subMod.reExports) {
          if (subRe.kind === 'star') {
            collectStarExternalReExports(subRe.target, inheritedTypeOnly || subRe.isType, seen);
          } else if (subRe.kind === 'named') {
            for (const it of subRe.items) {
              if (it.exported === 'default') continue;
              if (resolveExportTarget(subRe.target, it.imported)) continue;
              const extTarget = resolveExternalNamedExport(subRe.target, it.imported);
              if (extTarget) {
                const forceType = inheritedTypeOnly || subRe.isType || it.isType || extTarget.isType;
                if (extTarget.kind === 'ns') addExtNs(extTarget.spec, it.exported, forceType);
                else addExtNamed(extTarget.spec, extTarget.imported, it.exported, forceType);
              }
            }
          }
          // An internal `export * as ns` under the star comes with the other names of the module
          // (collectModuleExports).
        }
      };
      collectStarExternalReExports(re.target, re.isType, new Set([`${entry}\x000`, `${entry}\x001`]));
    } else if (re.kind === 'ns') {
      seenInternalNsAliases.add(re.alias);
      const gns = allocateName(namespaceLocalName(re.alias));
      internalNamespaces.push({ globalName: gns, targetFile: re.target, exported: true, exportAlias: re.alias, typeOnly: re.isType });
    }
  }

  // Materialize merged external re-export statements deterministically.
  // The entry follows the rule of every other module: what a module names itself comes before its stars, and a
  // value before a type. What the passes above collected is corrected by it, name by name.
  const namesExplicitly = (mod, name) => (
    name === 'default' ||
    mod.decls.some(d => d.exported && !d.isDefault && d.name === name) ||
    mod.localExports.some(le => le.exported === name) ||
    mod.externalReExports.some(ext => (ext.kind === 'named' && ext.items.some(i => i.exported === name)) || (ext.kind === 'ns' && ext.alias === name)) ||
    mod.reExports.some(re => (re.kind === 'named' && re.items.some(i => i.exported === name)) || (re.kind === 'ns' && re.alias === name))
  );
  const hasUnshadowedExtValueStar = (f, name, seen = new Set()) => {
    if (seen.has(f)) return false;
    seen.add(f);
    const mod = modules.get(f);
    if (!mod || namesExplicitly(mod, name)) return false;
    if (mod.externalReExports.some(ext => ext.kind === 'star' && !ext.isType)) return true;
    for (const re of mod.reExports) {
      if (re.kind === 'star' && !re.isType && hasUnshadowedExtValueStar(re.target, name, seen)) return true;
    }
    return false;
  };
  const resolveDirectExternalNamed = (targetFile, exportedName, seen = new Set()) => {
    if (seen.has(targetFile)) return null;
    seen.add(targetFile);
    const mod = modules.get(targetFile);
    if (!mod) return null;
    for (const extRec of mod.externalReExports) {
      if (extRec.kind === 'named') {
        const hit = extRec.items.find(it => it.exported === exportedName);
        if (hit) return { kind: 'named', spec: extRec.spec, imported: hit.imported, isType: !!(extRec.isType || hit.isType) };
      } else if (extRec.kind === 'ns' && extRec.alias === exportedName) {
        return { kind: 'ns', spec: extRec.spec, isType: !!extRec.isType };
      }
    }
    for (const subRe of mod.reExports) {
      if (subRe.kind === 'named') {
        const hit = subRe.items.find(it => it.exported === exportedName);
        if (hit) {
          const found = resolveDirectExternalNamed(subRe.target, hit.imported, seen);
          if (found) return { ...found, isType: !!(found.isType || subRe.isType || hit.isType) };
        }
      } else if (subRe.kind === 'star' && exportedName !== 'default') {
        const found = resolveDirectExternalNamed(subRe.target, exportedName, seen);
        if (found) return { ...found, isType: !!(found.isType || subRe.isType) };
      }
    }
    return null;
  };
  const collectDirectStarExtForName = (entryFile, name) => {
    const namedBySpec = new Map();
    const nsBySpec = new Map();
    const addNamed = (spec, imported, isType) => {
      const prev = namedBySpec.get(spec);
      if (!prev) namedBySpec.set(spec, { kind: 'named', spec, imported, isType: !!isType });
      else if (!isType) prev.isType = false;
    };
    const addNs = (spec, isType) => {
      const prev = nsBySpec.get(spec);
      if (!prev) nsBySpec.set(spec, { kind: 'ns', spec, isType: !!isType });
      else if (!isType) prev.isType = false;
    };
    const walkStar = (targetFile, inheritedTypeOnly, seen) => {
      const visitKey = `${targetFile}\x00${inheritedTypeOnly ? 1 : 0}`;
      if (seen.has(visitKey)) return;
      seen.add(visitKey);
      const subMod = modules.get(targetFile);
      if (!subMod) return;
      for (const extRec of subMod.externalReExports) {
        const typeFlag = !!(extRec.isType || inheritedTypeOnly);
        if (extRec.kind === 'ns') {
          if (extRec.alias === name) addNs(extRec.spec, typeFlag);
        } else if (extRec.kind === 'named') {
          for (const it of extRec.items) {
            if (it.exported === name) addNamed(extRec.spec, it.imported, typeFlag || it.isType);
          }
        }
      }
      for (const subRe of subMod.reExports) {
        if (subRe.kind === 'star') {
          walkStar(subRe.target, inheritedTypeOnly || subRe.isType, seen);
        } else if (subRe.kind === 'named') {
          for (const it of subRe.items) {
            if (it.exported !== name) continue;
            if (resolveExportTarget(subRe.target, it.imported)) continue;
            const extTarget = resolveDirectExternalNamed(subRe.target, it.imported);
            if (extTarget) {
              const forceType = !!(inheritedTypeOnly || subRe.isType || it.isType || extTarget.isType);
              if (extTarget.kind === 'ns') addNs(extTarget.spec, forceType);
              else addNamed(extTarget.spec, extTarget.imported, forceType);
            }
          }
        }
      }
    };
    const mod = modules.get(entryFile);
    if (mod) {
      for (const re of mod.reExports) {
        if (re.kind === 'star') {
          walkStar(re.target, re.isType, new Set([`${entryFile}\x000`, `${entryFile}\x001`]));
        }
      }
    }
    return [...nsBySpec.values(), ...namedBySpec.values()];
  };
  const setSingleExtReExport = (name, ext, typeOnly) => {
    entryPublicExports.delete(name);
    if (ext.kind === 'named' || ext.kind === 'default') {
      const imported = ext.kind === 'default' ? 'default' : ext.imported;
      for (const [k, rec] of extNsReExports) if (rec.alias === name) extNsReExports.delete(k);
      for (const [k, rec] of extNamedReExports) if (rec.exported === name && (rec.spec !== ext.spec || rec.imported !== imported)) extNamedReExports.delete(k);
      const k = `${ext.spec}\0${name}`;
      const prev = extNamedReExports.get(k);
      if (!prev) extNamedReExports.set(k, { spec: ext.spec, imported, exported: name, isType: typeOnly });
      else prev.isType = typeOnly;
    } else if (ext.kind === 'ns') {
      for (const [k, rec] of extNamedReExports) if (rec.exported === name) extNamedReExports.delete(k);
      for (const [k, rec] of extNsReExports) if (rec.alias === name && rec.spec !== ext.spec) extNsReExports.delete(k);
      const k = `${ext.spec}\0${name}`;
      const prev = extNsReExports.get(k);
      if (!prev) extNsReExports.set(k, { spec: ext.spec, alias: name, isType: typeOnly });
      else prev.isType = typeOnly;
    }
  };
  for (const name of memberNames(entry)) {
    if (name === 'default') continue;
    const r = resolveMember(entry, name, new Set());
    if (!r) continue;
    if (r.internal !== undefined) {
      entryPublicExports.set(name, { globalName: r.internal, typeOnly: r.typeOnly });
      for (const [k, rec] of extNamedReExports) if (rec.exported === name) extNamedReExports.delete(k);
      for (const [k, rec] of extNsReExports) if (rec.alias === name) extNsReExports.delete(k);
    } else if (hasUnshadowedExtValueStar(entry, name)) {
      if (entryPublicExports.has(name)) {
        for (const [k, rec] of extNamedReExports) if (rec.exported === name) extNamedReExports.delete(k);
        for (const [k, rec] of extNsReExports) if (rec.alias === name) extNsReExports.delete(k);
        continue;
      }
      const records = collectDirectStarExtForName(entry, name);
      if (records.length === 0) {
        if (r.viaLocalExport) {
          entryPublicExports.delete(name);
          for (const [k, rec] of extNamedReExports) if (rec.exported === name) extNamedReExports.delete(k);
          for (const [k, rec] of extNsReExports) if (rec.alias === name) extNsReExports.delete(k);
        } else {
          setSingleExtReExport(name, r.ext, r.typeOnly);
        }
      } else if (records.length === 1) {
        setSingleExtReExport(name, records[0], records[0].isType);
      } else {
        const valueRec = records.find(rec => !rec.isType);
        if (valueRec) {
          const match = !r.viaLocalExport && records.find(rec => !rec.isType && rec.kind === (r.ext.kind === 'ns' ? 'ns' : 'named') && rec.spec === r.ext.spec);
          setSingleExtReExport(name, match || valueRec, false);
        } else {
          setSingleExtReExport(name, r.ext, r.typeOnly);
        }
      }
    } else {
      setSingleExtReExport(name, r.ext, r.typeOnly);
    }
  }
  const entryExternalReExports = [];
  for (const rec of extStarReExports.values()) {
    entryExternalReExports.push(`export ${rec.isType ? 'type ' : ''}* from ${JSON.stringify(rec.spec)};`);
  }
  for (const rec of extNsReExports.values()) {
    entryExternalReExports.push(`export ${rec.isType ? 'type ' : ''}* as ${renderModuleName(rec.alias)} from ${JSON.stringify(rec.spec)};`);
  }
  const namedReBySpec = new Map();
  for (const rec of extNamedReExports.values()) {
    // Explicit entry exports take precedence over star-propagated external re-exports (avoids TS2484).
    if (entryPublicExports.has(rec.exported)) continue;
    if (!namedReBySpec.has(rec.spec)) namedReBySpec.set(rec.spec, []);
    namedReBySpec.get(rec.spec).push(rec);
  }
  for (const [spec, list] of namedReBySpec.entries()) {
    const allType = list.every(it => it.isType);
    const parts = list.map(it => {
      const prefix = !allType && it.isType ? 'type ' : '';
      return it.imported === it.exported ? `${prefix}${renderModuleName(it.imported)}` : `${prefix}${renderModuleName(it.imported)} as ${renderModuleName(it.exported)}`;
    });
    entryExternalReExports.push(`export ${allType ? 'type ' : ''}{ ${parts.join(', ')} } from ${JSON.stringify(spec)};`);
  }

  if (diagnostics.length > 0) return { code: null, diagnostics };

  // 6. Emit final bundled `.d.ts`.
  const chunks = [];

  // The members of each synthesized namespace. Unlike `export *`, a namespace holds the default export, and
  // what the module re-exports from an external module needs an import of its own, emitted below.
  const namespaceMembers = (file) => {
    const out = collectModuleExports(file);
    const def = resolveExportTarget(file, 'default');
    if (def) out.set('default', def);
    const addExternalNamespace = (alias, spec, isType) => {
      const key = `${spec}\0ns\0*`;
      let rec = extBindings.get(key);
      if (!rec) {
        rec = { spec, kind: 'ns', imported: '*', globalLocal: allocateName(namespaceLocalName(alias)), isType };
        extBindings.set(key, rec);
      } else if (!isType) rec.isType = false;
      out.set(alias, { globalName: rec.globalLocal, typeOnly: isType });
    };
    const addExternalNamed = (exported, spec, imported, isType) => {
      const key = `${spec}\0named\0${imported}`;
      let rec = extBindings.get(key);
      if (!rec) {
        const want = exported === 'default' || RESERVED_WORDS.has(exported) || renderModuleName(exported) !== exported ? '_ext' : exported;
        rec = { spec, kind: 'named', imported, globalLocal: allocateName(want), isType };
        extBindings.set(key, rec);
      } else if (!isType) rec.isType = false;
      out.set(exported, { globalName: rec.globalLocal, typeOnly: isType });
    };
    const names = new Set(out.keys());
    names.add('default');
    for (const name of memberNames(file)) names.add(name);
    for (const name of names) {
      const r = resolveMember(file, name, new Set());
      if (!r) continue;
      const nsTypeOnly = !!(r.typeOnly && (!r.viaTypeStar || r.inTypeStarMap || r.typeStarLocksValue));
      if (r.internal !== undefined) {
        out.set(name, { globalName: r.internal, typeOnly: nsTypeOnly });
      } else if (r.ext.viaImport) {
        const rec = extBindings.get(r.ext.kind === 'named' ? `${r.ext.spec}\0named\0${r.ext.imported}` : `${r.ext.spec}\0${r.ext.kind}\0*`);
        if (!rec) continue;
        if (!nsTypeOnly) rec.isType = false;
        out.set(name, { globalName: rec.globalLocal, typeOnly: nsTypeOnly });
      } else if (r.ext.kind === 'ns') {
        addExternalNamespace(name, r.ext.spec, nsTypeOnly);
      } else {
        addExternalNamed(name, r.ext.spec, r.ext.imported, nsTypeOnly);
      }
    }
    return out;
  };
  for (let i = 0; i < internalNamespaces.length; i++) {
    internalNamespaces[i].members = namespaceMembers(internalNamespaces[i].targetFile);
  }

  // 6a. External bare imports (sorted deterministically by specifier).
  const bySpec = new Map();
  for (const rec of extBindings.values()) {
    if (!bySpec.has(rec.spec)) bySpec.set(rec.spec, { def: null, ns: null, named: [] });
    const b = bySpec.get(rec.spec);
    if (rec.kind === 'default') b.def = rec;
    else if (rec.kind === 'ns') b.ns = rec;
    else b.named.push(rec);
  }
  for (const spec of Array.from(bySpec.keys()).sort()) {
    const b = bySpec.get(spec);
    if (b.def) {
      chunks.push(`import ${b.def.isType ? 'type ' : ''}${b.def.globalLocal} from ${JSON.stringify(spec)};`);
    }
    if (b.ns) {
      chunks.push(`import ${b.ns.isType ? 'type ' : ''}* as ${b.ns.globalLocal} from ${JSON.stringify(spec)};`);
    }
    if (b.named.length > 0) {
      const allType = b.named.every(it => it.isType);
      const rendered = b.named.map(it => {
        const prefix = !allType && it.isType ? 'type ' : '';
        return it.imported === it.globalLocal ? `${prefix}${renderModuleName(it.imported)}` : `${prefix}${renderModuleName(it.imported)} as ${it.globalLocal}`;
      });
      chunks.push(`import ${allType ? 'type ' : ''}{ ${rendered.join(', ')} } from ${JSON.stringify(spec)};`);
    }
  }

  // 6b. All module declarations in dependency order (top-level scope; non-exported unless directly public).
  const emittedDirectExports = new Set();
  let hasAnyExport = false;

  const globalScriptChunks = [];
  const inlineExportedMerge = new Map(); // globalName -> `${file}#${name}` of the declaration exported inline
  // `file#name` keys whose declarations include a value (const, function, class, enum, namespace, ...).
  // Exporting any one of merged declarations exports the whole symbol, so a type-only export of such a
  // name must stay a trailing `export type { … }`.
  const mergedWithValue = new Set();
  for (const file of order) {
    for (const d of modules.get(file).decls) {
      if (d.name && d.kind !== 'type' && d.kind !== 'interface') mergedWithValue.add(`${file}#${d.name}`);
    }
  }
  for (const file of order) {
    const mod = modules.get(file);
    // A side-effect import of an inlined file is dropped, except for a script holding ambient module
    // declarations: those cannot be moved into a module bundle, so the import keeps pointing at it.
    for (const se of mod.internalSideEffects) {
      const target = modules.get(se.target);
      if (target && target.isScript && target.hasAmbientModule) chunks.push(se.stmt);
    }
    if (isGlobalScript(file)) {
      for (const d of mod.decls) {
        const rewritten = rewriteInlineImportTypes(d.raw, file, fileMap, resolveExportTarget, diagnostics, resolveSpec, entry);
        globalScriptChunks.push(rewritten.replace(/^declare\s+/, ''));
      }
      continue;
    }
    renameDeclarations(file, dtsByFile.get(file), mod.decls, moduleRenameMap.get(file), diagnostics, bindCache);
    if (diagnostics.length) return { code: null, diagnostics };
    for (const d of mod.decls) {
      const gname = d.name ? symbolGlobalName.get(`${file}#${d.name}`) : (d.syntheticName || null);
      const rewritten = rewriteInlineImportTypes(d.raw, file, fileMap, resolveExportTarget, diagnostics, resolveSpec, entry);

      if (file === entry && d.isDefault) {
        chunks.push(rewritten);
        hasAnyExport = true;
        continue;
      }

      const pub = gname ? entryPublicExports.get(gname) : null;
      // Merged declarations (interface + interface, namespace + function, ...) must be all exported or
      // all local: once one of them is exported inline, the others from the same file follow.
      const mergeKey = d.name ? `${file}#${d.name}` : null;
      const isMergePartner = !!(mergeKey && inlineExportedMerge.get(gname) === mergeKey);
      const canInlineExport = !!(pub && pub.globalName === gname && (!emittedDirectExports.has(gname) || isMergePartner) &&
        (!pub.typeOnly || ((d.kind === 'type' || d.kind === 'interface') && !mergedWithValue.has(mergeKey))));

      if (canInlineExport) {
        let line = rewritten;
        if (!/^export\s+/.test(line)) line = `export ${line}`;
        chunks.push(line);
        emittedDirectExports.add(gname);
        if (mergeKey) inlineExportedMerge.set(gname, mergeKey);
        hasAnyExport = true;
      } else {
        chunks.push(stripExportPrefix(rewritten, true));
      }
    }
  }

  if (diagnostics.length > 0) return { code: null, diagnostics };
  if (globalScriptChunks.length > 0) {
    // No re-indentation: a multi-line template literal type would change its value.
    chunks.push(`declare global {\n${globalScriptChunks.join('\n')}\n}`);
  }

  // 6c. Synthesized internal/exported namespaces (`declare namespace M { export { ... }; }`).
  for (const ns of internalNamespaces) {
    const subExports = ns.members ?? namespaceMembers(ns.targetFile);
    const valueItems = [];
    const typeItems = [];
    for (const [expName, rec] of subExports.entries()) {
      const spec = expName === rec.globalName ? expName : `${rec.globalName} as ${renderModuleName(expName)}`;
      if (rec.typeOnly) typeItems.push(spec);
      else valueItems.push(spec);
    }
    const bodyLines = [];
    if (valueItems.length > 0) bodyLines.push(`    export { ${valueItems.join(', ')} };`);
    if (typeItems.length > 0) bodyLines.push(`    export type { ${typeItems.join(', ')} };`);
    if (ns.exported && !ns.typeOnly && ns.exportAlias === ns.globalName) {
      chunks.push(`export declare namespace ${ns.globalName} {\n${bodyLines.join('\n')}\n}`);
      hasAnyExport = true;
    } else {
      chunks.push(`declare namespace ${ns.globalName} {\n${bodyLines.join('\n')}\n}`);
      if (ns.exported) {
        const spec = ns.exportAlias === ns.globalName ? ns.globalName : `${ns.globalName} as ${renderModuleName(ns.exportAlias)}`;
        chunks.push(ns.typeOnly ? `export type { ${spec} };` : `export { ${spec} };`);
        hasAnyExport = true;
      }
    }
  }

  // 6d. Entry default export expression (`export default Foo;`).
  if (entryMod.hasDefaultExportExpr) {
    const rmap = moduleRenameMap.get(entry);
    const loc = entryMod.hasDefaultExportExpr.local;
    const target = rmap.get(loc) || loc;
    chunks.push(`export default ${target};`);
    hasAnyExport = true;
  }

  // 6e. Entry external re-exports (`export ... from "bare"`).
  for (const stmt of entryExternalReExports) {
    chunks.push(stmt);
    hasAnyExport = true;
  }

  // 6f. Trailing explicit export lists (preserving value vs type-only distinction).
  const trailingValues = [];
  const trailingTypes = [];
  for (const [exportedName, rec] of entryPublicExports.entries()) {
    if (emittedDirectExports.has(exportedName)) continue;
    const spec = exportedName === rec.globalName ? exportedName : `${rec.globalName} as ${renderModuleName(exportedName)}`;
    if (rec.typeOnly) trailingTypes.push(spec);
    else trailingValues.push(spec);
  }
  if (trailingValues.length > 0) {
    chunks.push(`export { ${trailingValues.join(', ')} };`);
    hasAnyExport = true;
  }
  if (trailingTypes.length > 0) {
    chunks.push(`export type { ${trailingTypes.join(', ')} };`);
    hasAnyExport = true;
  }

  // Always preserve module semantics so non-exported declarations never leak into global scope.
  if (!hasAnyExport) {
    chunks.push('export {};');
  }

  return { code: chunks.join('\n') + '\n', diagnostics: [] };
}

function normalizeFileMap(rawFiles) {
  if (!rawFiles) return null;
  const out = Object.create(null);
  for (const [k, v] of Object.entries(rawFiles)) {
    out[normalizeVirtualPath(k)] = v;
  }
  return out;
}

function bundleDeclarationsSync(options) {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarationsSync requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources, diagnostics: graphDiags } = discoverGraph(options.entry, fileMap);
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }
  const batchEntries = order.map(file => ({ file, source: sources.get(file) }));
  const results = emitDeclarationsSync(batchEntries, { concurrency: options.concurrency });

  const diagnostics = [];
  const dtsByFile = new Map();
  for (let i = 0; i < order.length; i++) {
    const r = results[i];
    if (r.code === null || r.diagnostics.length > 0) {
      diagnostics.push(...r.diagnostics);
    } else {
      dtsByFile.set(order[i], r.code);
    }
  }
  if (diagnostics.length > 0) {
    return { code: null, files: order, diagnostics };
  }
  const assembled = assembleBundle(entry, order, dtsByFile, fileMap);
  return { code: assembled.code, files: order, diagnostics: assembled.diagnostics };
}

async function bundleDeclarations(options) {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarations requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources, diagnostics: graphDiags } = discoverGraph(options.entry, fileMap);
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }
  const batchEntries = order.map(file => ({ file, source: sources.get(file) }));
  const results = await emitDeclarations(batchEntries, { concurrency: options.concurrency });

  const diagnostics = [];
  const dtsByFile = new Map();
  for (let i = 0; i < order.length; i++) {
    const r = results[i];
    if (r.code === null || r.diagnostics.length > 0) {
      diagnostics.push(...r.diagnostics);
    } else {
      dtsByFile.set(order[i], r.code);
    }
  }
  if (diagnostics.length > 0) {
    return { code: null, files: order, diagnostics };
  }
  const assembled = assembleBundle(entry, order, dtsByFile, fileMap);
  return { code: assembled.code, files: order, diagnostics: assembled.diagnostics };
}

module.exports = {
  bundleDeclarations,
  bundleDeclarationsSync,
  __internal: {
    assembleBundle,
    extractRelativeSpecifiers,
    normalizeVirtualPath,
    normalizeFileMap,
    isRelativeSpec,
  },
};
