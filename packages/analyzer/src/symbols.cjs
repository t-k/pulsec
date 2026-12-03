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

/**
 * Analyze symbol-level references for all imported bindings in a single module.
 * Distinguishes used vs unused imported bindings, tracks reference offsets and kinds
 * (`call` | `member` | `reexport` | `value` | `type`), and respects basic block-level shadowing.
 */
function analyzeModuleSymbolUsage(file, source, analysis) {
  const code = typeof source === 'string'
    ? source
    : Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('utf8');

  const importRanges = [];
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

  for (let i = 0; i < analysis.exports.length; i++) {
    const exp = analysis.exports[i];
    if (exp.declaration === 'named' || exp.declaration === 'default') {
      exportNamedRanges.push({ start: exp.start, end: exp.end });
    }
  }

  // Block-scoped shadowing stack: each entry is a Set<string> of locally shadowed names.
  const scopeStack = [new Set()];
  const tmplBraceStack = [];
  let braceDepth = 0;
  let prevNonWs = '';
  let prevWord = '';
  let expectingDeclName = false;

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
      expectingDeclName = false;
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
      expectingDeclName = false;
      continue;
    }

    if (cc === 123) { // '{'
      braceDepth++;
      scopeStack.push(new Set());
      prevNonWs = '{';
      prevWord = '';
      expectingDeclName = false;
      i++;
      continue;
    }

    if (cc === 125) { // '}'
      if (braceDepth > 0) braceDepth--;
      if (scopeStack.length > 1) scopeStack.pop();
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
      expectingDeclName = false;
      continue;
    }

    if (isIdentStart(cc)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(code.charCodeAt(i))) i++;
      const word = code.slice(start, i);

      if (inRanges(start, importRanges)) {
        prevNonWs = 'id';
        prevWord = word;
        continue;
      }

      // Track simple block-level variable/function/class declarations for shadowing.
      if (expectingDeclName && scopeStack.length > 1) {
        scopeStack[scopeStack.length - 1].add(word);
        expectingDeclName = false;
        prevNonWs = 'id';
        prevWord = word;
        continue;
      }

      if (word === 'const' || word === 'let' || word === 'var' || word === 'function' || word === 'class') {
        expectingDeclName = true;
        prevNonWs = 'kw';
        prevWord = word;
        continue;
      }

      expectingDeclName = false;

      // Skip property access rhs (`obj.foo`) and non-shorthand object keys (`{ foo: 1 }`).
      if (prevNonWs !== '.') {
        let look = i;
        while (look < len && isWs(code.charCodeAt(look))) look++;
        const nextCh = look < len ? code[look] : '';
        const isObjPropKey = (prevNonWs === '{' || prevNonWs === ',') && nextCh === ':';
        if (!isObjPropKey) {
          const binding = bindingsByLocal.get(word);
          if (binding && !isShadowed(word)) {
            let refKind = binding.isType ? 'type' : 'value';
            if (inRanges(start, exportNamedRanges)) {
              refKind = 'reexport';
            } else if (nextCh === '(') {
              refKind = 'call';
            } else if (nextCh === '.' || nextCh === '[') {
              refKind = 'member';
            }
            binding.used = true;
            binding.references.push({ start, end: i, kind: refKind });
          }
        }
      }

      prevNonWs = 'id';
      prevWord = word;
      continue;
    }

    prevNonWs = code[i];
    if (prevNonWs !== ',' && prevNonWs !== '?' && prevNonWs !== '!') {
      expectingDeclName = false;
    }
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
