'use strict';

function isIdentStart(cc) {
  return (cc >= 65 && cc <= 90)
    || (cc >= 97 && cc <= 122)
    || cc === 95
    || cc === 36
    || cc >= 0x80;
}

function isIdentPart(cc) {
  return isIdentStart(cc) || (cc >= 48 && cc <= 57);
}

function isWs(cc) {
  return cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 11 || cc === 12;
}

function inRanges(pos, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (pos >= ranges[i].start && pos < ranges[i].end) return true;
  }
  return false;
}

function buildUtf16ToByteMap(code) {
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
 * parameter-level, and named function/class expression shadowing.
 *
 * Offsets match the input representation: UTF-16 code units for string inputs,
 * UTF-8 byte offsets for Uint8Array/Buffer inputs.
 */
function analyzeModuleSymbolUsage(file, source, analysis) {
  const isBinary = typeof source !== 'string';
  const buf = isBinary ? Buffer.from(source.buffer, source.byteOffset, source.byteLength) : null;
  const code = isBinary ? buf.toString('utf8') : source;
  const utf16ToByte = (isBinary && buf.length !== code.length) ? buildUtf16ToByteMap(code) : null;
  const toOffset = utf16ToByte ? (idx => utf16ToByte[idx]) : (idx => idx);

  const importRanges = [];
  const reexportRanges = [];
  const exportNamedRanges = [];
  const bindingList = [];
  const bindingsByLocal = new Map();

  for (let i = 0; i < analysis.imports.length; i++) {
    const imp = analysis.imports[i];
    importRanges.push({ start: imp.start, end: imp.end });
    if (!Array.isArray(imp.bindings) || imp.bindings.length === 0) continue;
    for (let b = 0; b < imp.bindings.length; b++) {
      const bind = imp.bindings[b];
      if (!bind.local) continue;
      const entry = {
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

  // Block-scoped shadowing stack: each entry is a Set<string> of locally shadowed names.
  const scopeStack = [new Set()];
  let pendingBlockNames = [];
  const tmplBraceStack = [];
  let braceDepth = 0;
  let prevNonWs = '';
  let prevWord = '';
  let stmtStart = true;
  let expectingDeclName = false;
  let expectingExprName = false;
  let expectingFnParams = false;
  let inFnParamList = false;
  let fnParamDepth = 0;
  let fnParamBraceDepth = 0;
  let fnParamBracketDepth = 0;
  let fnParamAngleDepth = 0;
  let expectParamName = false;
  let inTypeStmt = false;
  let typeStmtBraceDepth = 0;
  let inInterfaceStmt = false;
  let justDeclaredVar = false;
  let inVarTypeAnnot = false;
  let varTypeAnnotBraceDepth = 0;

  const isShadowed = name => {
    for (let s = scopeStack.length - 1; s >= 1; s--) {
      if (scopeStack[s].has(name)) return true;
    }
    return false;
  };

  const len = code.length;
  let i = 0;
  while (i < len) {
    const cc = code.charCodeAt(i);

    if (isWs(cc)) {
      if (cc === 10 || cc === 13) {
        if (inTypeStmt && !inInterfaceStmt && braceDepth === typeStmtBraceDepth && prevNonWs === 'id') {
          inTypeStmt = false;
        }
      }
      i++;
      continue;
    }

    // Comments
    if (cc === 47 && i + 1 < len) {
      const next = code.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i + 1 < len && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
        i = i + 1 < len ? i + 2 : len;
        continue;
      }
    }

    // String literals
    if (cc === 39 || cc === 34) {
      const quote = cc;
      i++;
      while (i < len) {
        const c = code.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        i++;
        if (c === quote) break;
      }
      prevNonWs = 'str';
      prevWord = '';
      stmtStart = false;
      expectingDeclName = false;
      expectingExprName = false;
      continue;
    }

    // Template literals (skip static chunks, scan inside `${ ... }`)
    if (cc === 96) {
      i++;
      while (i < len) {
        const c = code.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (c === 96) { i++; break; }
        if (c === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) {
          i += 2;
          tmplBraceStack.push(braceDepth);
          braceDepth++;
          scopeStack.push(new Set());
          break;
        }
        i++;
      }
      prevNonWs = '`';
      prevWord = '';
      stmtStart = false;
      expectingDeclName = false;
      expectingExprName = false;
      continue;
    }

    if (cc === 40) { // '('
      if (expectingFnParams) {
        expectingFnParams = false;
        inFnParamList = true;
        fnParamDepth = 1;
        fnParamBraceDepth = 0;
        fnParamBracketDepth = 0;
        fnParamAngleDepth = 0;
        expectParamName = true;
      } else if (inFnParamList) {
        fnParamDepth++;
      }
      prevNonWs = '(';
      prevWord = '';
      stmtStart = false;
      expectingDeclName = false;
      expectingExprName = false;
      i++;
      continue;
    }

    if (cc === 41) { // ')'
      if (inFnParamList) {
        fnParamDepth--;
        if (fnParamDepth <= 0) {
          inFnParamList = false;
          fnParamDepth = 0;
          expectParamName = false;
        }
      }
      if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth) {
        inVarTypeAnnot = false;
      }
      justDeclaredVar = false;
      prevNonWs = ')';
      prevWord = '';
      stmtStart = false;
      expectingDeclName = false;
      expectingExprName = false;
      i++;
      continue;
    }

    if (cc === 123) { // '{'
      braceDepth++;
      if (inFnParamList) {
        fnParamBraceDepth++;
        expectParamName = false;
        scopeStack.push(new Set());
      } else {
        const scope = new Set();
        for (let p = 0; p < pendingBlockNames.length; p++) {
          scope.add(pendingBlockNames[p]);
        }
        pendingBlockNames = [];
        scopeStack.push(scope);
      }
      prevNonWs = '{';
      prevWord = '';
      stmtStart = true;
      expectingDeclName = false;
      expectingExprName = false;
      expectingFnParams = false;
      justDeclaredVar = false;
      i++;
      continue;
    }

    if (cc === 125) { // '}'
      if (braceDepth > 0) braceDepth--;
      if (inFnParamList && fnParamBraceDepth > 0) fnParamBraceDepth--;
      if (scopeStack.length > 1) scopeStack.pop();
      if (inInterfaceStmt && braceDepth === typeStmtBraceDepth) {
        inTypeStmt = false;
        inInterfaceStmt = false;
      }
      i++;
      if (tmplBraceStack.length > 0 && tmplBraceStack[tmplBraceStack.length - 1] === braceDepth) {
        tmplBraceStack.pop();
        while (i < len) {
          const c = code.charCodeAt(i);
          if (c === 92) { i += 2; continue; }
          if (c === 96) { i++; break; }
          if (c === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) {
            i += 2;
            tmplBraceStack.push(braceDepth);
            braceDepth++;
            scopeStack.push(new Set());
            break;
          }
          i++;
        }
      }
      prevNonWs = '}';
      prevWord = '';
      stmtStart = true;
      expectingDeclName = false;
      expectingExprName = false;
      continue;
    }

    if (cc === 91) { // '['
      if (inFnParamList) {
        fnParamBracketDepth++;
        expectParamName = false;
      }
      prevNonWs = '[';
      prevWord = '';
      stmtStart = false;
      justDeclaredVar = false;
      i++;
      continue;
    }

    if (cc === 93) { // ']'
      if (inFnParamList && fnParamBracketDepth > 0) fnParamBracketDepth--;
      prevNonWs = ']';
      prevWord = '';
      stmtStart = false;
      i++;
      continue;
    }

    if (isIdentStart(cc)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(code.charCodeAt(i))) i++;
      const word = code.slice(start, i);
      const startOff = toOffset(start);
      const endOff = toOffset(i);

      if (inRanges(startOff, importRanges) || inRanges(startOff, reexportRanges)) {
        prevNonWs = 'id';
        prevWord = word;
        stmtStart = false;
        continue;
      }

      if (inFnParamList && expectParamName && fnParamDepth === 1 && fnParamBraceDepth === 0 && fnParamBracketDepth === 0) {
        if (word !== 'public' && word !== 'private' && word !== 'protected' && word !== 'readonly' && word !== 'override') {
          pendingBlockNames.push(word);
          expectParamName = false;
          justDeclaredVar = true;
          prevNonWs = 'id';
          prevWord = word;
          stmtStart = false;
          continue;
        }
      }

      // Named function/class expression: name is scoped only to its own body, NOT the enclosing block.
      if (expectingExprName) {
        pendingBlockNames.push(word);
        expectingExprName = false;
        prevNonWs = 'id';
        prevWord = word;
        stmtStart = false;
        continue;
      }

      // Track variable/function/class declarations (shadowing inside blocks, type-annotation tracking everywhere).
      if (expectingDeclName) {
        if (scopeStack.length > 1) {
          scopeStack[scopeStack.length - 1].add(word);
        }
        expectingDeclName = false;
        justDeclaredVar = true;
        prevNonWs = 'id';
        prevWord = word;
        stmtStart = false;
        continue;
      }

      if (word === 'const' || word === 'let' || word === 'var') {
        expectingDeclName = true;
        if (braceDepth === 0) { inTypeStmt = false; inInterfaceStmt = false; }
        prevNonWs = 'kw';
        prevWord = word;
        stmtStart = false;
        continue;
      }

      if (word === 'function' || word === 'class') {
        if (stmtStart) {
          expectingDeclName = true;
        } else {
          expectingExprName = true;
        }
        if (word === 'function') expectingFnParams = true;
        if (braceDepth === 0) { inTypeStmt = false; inInterfaceStmt = false; }
        prevNonWs = 'kw';
        prevWord = word;
        stmtStart = false;
        continue;
      }

      if (stmtStart && (word === 'type' || word === 'interface')) {
        inTypeStmt = true;
        typeStmtBraceDepth = braceDepth;
        inInterfaceStmt = (word === 'interface');
        prevNonWs = 'kw';
        prevWord = word;
        stmtStart = false;
        continue;
      }

      expectingDeclName = false;
      expectingExprName = false;

      // Skip property access rhs (`obj.foo`), non-shorthand object keys (`{ foo: 1 }`),
      // and exported alias names (`export { local as alias }`).
      if (prevNonWs !== '.') {
        let look = i;
        while (look < len && isWs(code.charCodeAt(look))) look++;
        const nextCh = look < len ? code[look] : '';
        const isObjPropKey = (prevNonWs === '{' || prevNonWs === ',') && nextCh === ':';
        const inExportNamed = inRanges(startOff, exportNamedRanges);
        const isExportAlias = inExportNamed && prevWord === 'as';
        if (!isObjPropKey && !isExportAlias) {
          const binding = bindingsByLocal.get(word);
          if (binding && !isShadowed(word)) {
            let refKind = binding.isType ? 'type' : 'value';
            if (inExportNamed) {
              refKind = 'reexport';
            } else if (binding.isType || inTypeStmt || inVarTypeAnnot || prevWord === 'as' || prevWord === 'satisfies' || prevWord === 'implements') {
              refKind = 'type';
            } else if (nextCh === '(') {
              refKind = 'call';
            } else if (nextCh === '.' || nextCh === '[') {
              refKind = 'member';
            }
            binding.used = true;
            binding.references.push({ start: startOff, end: endOff, kind: refKind });
          }
        }
      }

      if (stmtStart && (word === 'export' || word === 'default' || word === 'async' || word === 'declare' || word === 'abstract')) {
        // Keep stmtStart true so `export async function f()` / `export default class C` remain declarations.
      } else {
        stmtStart = false;
      }
      justDeclaredVar = false;
      prevNonWs = 'id';
      prevWord = word;
      continue;
    }

    const ch = code[i];
    if (ch === ';') {
      stmtStart = true;
      if (inTypeStmt && braceDepth === typeStmtBraceDepth) {
        inTypeStmt = false;
        inInterfaceStmt = false;
      }
      inVarTypeAnnot = false;
      justDeclaredVar = false;
      expectingDeclName = false;
      expectingExprName = false;
      expectingFnParams = false;
      pendingBlockNames = [];
    } else if (ch === ':') {
      if (justDeclaredVar) {
        inVarTypeAnnot = true;
        varTypeAnnotBraceDepth = braceDepth;
        justDeclaredVar = false;
      }
      stmtStart = false;
    } else if (ch === '=') {
      if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth) {
        inVarTypeAnnot = false;
      }
      if (inFnParamList) {
        expectParamName = false;
      }
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === '<') {
      if (inFnParamList && (inVarTypeAnnot || fnParamAngleDepth > 0)) {
        fnParamAngleDepth++;
      }
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === '>') {
      if (inFnParamList && fnParamAngleDepth > 0) {
        fnParamAngleDepth--;
      }
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === ',') {
      if (inVarTypeAnnot && braceDepth === varTypeAnnotBraceDepth && fnParamAngleDepth === 0) {
        inVarTypeAnnot = false;
      }
      if (inFnParamList && fnParamDepth === 1 && fnParamBraceDepth === 0 && fnParamBracketDepth === 0 && fnParamAngleDepth === 0) {
        expectParamName = true;
      }
      justDeclaredVar = false;
      stmtStart = false;
    } else if (ch === '*' && prevWord === 'function') {
      // Generator `function* name()` — keep expectingDeclName / expectingExprName / expectingFnParams
      stmtStart = false;
    } else {
      stmtStart = false;
      if (ch !== '?' && ch !== '!') {
        expectingDeclName = false;
        expectingExprName = false;
        justDeclaredVar = false;
      }
    }
    prevNonWs = ch;
    prevWord = '';
    i++;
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
