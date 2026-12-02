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

  // Support TS ESM extension mapping: `./foo.js` -> `./foo.ts`, `.mjs` -> `.mts`, `.cjs` -> `.cts`.
  if (/\.(?:[cm]?js|jsx)$/i.test(joined)) {
    const mapped = joined
      .replace(/\.mjs$/i, '.mts')
      .replace(/\.cjs$/i, '.cts')
      .replace(/\.jsx$/i, '.tsx')
      .replace(/\.js$/i, '.ts');
    candidates.push(mapped);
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
  if (fileMap) {
    return fileMap[filePath];
  }
  return fs.readFileSync(filePath);
}

// Fast lexical scan of top-level import/export module specifiers from raw TS source for graph discovery.
function extractRelativeSpecifiers(sourceText) {
  const specs = [];
  const len = sourceText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const c = sourceText[i];
    if (c === '/' && sourceText[i + 1] === '/') {
      i += 2;
      while (i < len && sourceText[i] !== '\n' && sourceText[i] !== '\r') i++;
      continue;
    }
    if (c === '/' && sourceText[i + 1] === '*') {
      const end = sourceText.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      while (i < len && sourceText[i] !== c) {
        if (sourceText[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (c === '`') {
      i++;
      while (i < len && sourceText[i] !== '`') {
        if (sourceText[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (c === '{') { braceDepth++; i++; continue; }
    if (c === '}') { if (braceDepth > 0) braceDepth--; i++; continue; }
    if (c === '(') { parenDepth++; i++; continue; }
    if (c === ')') { if (parenDepth > 0) parenDepth--; i++; continue; }
    if (c === '[') { bracketDepth++; i++; continue; }
    if (c === ']') { if (bracketDepth > 0) bracketDepth--; i++; continue; }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 &&
        (sourceText.startsWith('import', i) || sourceText.startsWith('export', i))) {
      const prev = i > 0 ? sourceText[i - 1] : '';
      const next = sourceText[i + 6] || '';
      if (!/[A-Za-z0-9_$]/.test(prev) && !/[A-Za-z0-9_$]/.test(next)) {
        // Scan to statement end `;` or newline-terminated `from "..."`
        let j = i + 6;
        let dBrace = 0;
        while (j < len) {
          const ch = sourceText[j];
          if (ch === '{') { dBrace++; j++; continue; }
          if (ch === '}') { if (dBrace > 0) dBrace--; j++; continue; }
          if (ch === ';' && dBrace === 0) { j++; break; }
          if ((ch === '"' || ch === "'") && dBrace === 0) {
            const q = ch;
            const sStart = j + 1;
            j++;
            while (j < len && sourceText[j] !== q) {
              if (sourceText[j] === '\\') j += 2;
              else j++;
            }
            const spec = sourceText.slice(sStart, j);
            if (isRelativeSpec(spec)) specs.push(spec);
            j++;
            // Stop scanning this import/export once specifier is captured.
            while (j < len && sourceText[j] !== ';' && sourceText[j] !== '\n') j++;
            break;
          }
          if (ch === '\n' && dBrace === 0) break;
          j++;
        }
        i = j;
        continue;
      }
    }
    i++;
  }
  return specs;
}

// Splits emitted `.d.ts` text into top-level statements while respecting comments, strings, and `{ ... }` blocks.
function splitDtsStatements(dtsCode) {
  const stmts = [];
  const len = dtsCode.length;
  let i = 0;

  while (i < len) {
    while (i < len && (dtsCode[i] === ' ' || dtsCode[i] === '\t' || dtsCode[i] === '\n' || dtsCode[i] === '\r')) i++;
    if (i >= len) break;

    const start = i;
    // Preserve leading comments attached to statement
    while (i < len) {
      if (dtsCode[i] === '/' && dtsCode[i + 1] === '/') {
        i += 2;
        while (i < len && dtsCode[i] !== '\n' && dtsCode[i] !== '\r') i++;
        while (i < len && (dtsCode[i] === ' ' || dtsCode[i] === '\t' || dtsCode[i] === '\n' || dtsCode[i] === '\r')) i++;
        continue;
      }
      if (dtsCode[i] === '/' && dtsCode[i + 1] === '*') {
        const end = dtsCode.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        while (i < len && (dtsCode[i] === ' ' || dtsCode[i] === '\t' || dtsCode[i] === '\n' || dtsCode[i] === '\r')) i++;
        continue;
      }
      break;
    }
    if (i >= len) break;

    let brace = 0, paren = 0, bracket = 0;
    let sawBlock = false;
    // Detect block declarations (`interface`, `class`, `enum`, `namespace`) which end at `}` without `;`.
    const headSlice = dtsCode.slice(i, i + 64);
    const isBlockDecl = /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(?:interface|class|enum|namespace)\b/.test(headSlice);

    while (i < len) {
      const c = dtsCode[i];
      if (c === '/' && dtsCode[i + 1] === '/') {
        i += 2;
        while (i < len && dtsCode[i] !== '\n' && dtsCode[i] !== '\r') i++;
        continue;
      }
      if (c === '/' && dtsCode[i + 1] === '*') {
        const end = dtsCode.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        i++;
        while (i < len && dtsCode[i] !== c) {
          if (dtsCode[i] === '\\') i += 2;
          else i++;
        }
        i++;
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
      if (c === '(') paren++;
      else if (c === ')') { if (paren > 0) paren--; }
      else if (c === '[') bracket++;
      else if (c === ']') { if (bracket > 0) bracket--; }
      else if (c === '{') { brace++; sawBlock = true; }
      else if (c === '}') {
        if (brace > 0) brace--;
        if (isBlockDecl && sawBlock && brace === 0 && paren === 0 && bracket === 0) {
          i++;
          // Consume optional trailing `;` after block
          while (i < len && (dtsCode[i] === ' ' || dtsCode[i] === '\t')) i++;
          if (dtsCode[i] === ';') i++;
          break;
        }
      } else if (c === ';' && brace === 0 && paren === 0 && bracket === 0) {
        i++;
        break;
      }
      i++;
    }
    const stmt = dtsCode.slice(start, i).trim();
    if (stmt) stmts.push(stmt);
  }
  return stmts;
}

// Rewrites identifier references inside a `.d.ts` declaration according to `renameMap` (oldName -> newName),
// skipping comments, string literals, and member access `.Prop` (while preserving `...Spread`).
function rewriteIdentifiers(code, renameMap) {
  if (!renameMap || renameMap.size === 0) return code;
  const len = code.length;
  let out = '';
  let lastCopy = 0;
  let i = 0;

  while (i < len) {
    const c = code.charCodeAt(i);
    if (c === 47 /* / */ && i + 1 < len) {
      const next = code.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (next === 42) {
        const end = code.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
    }
    if (c === 34 || c === 39) {
      const q = c;
      i++;
      while (i < len) {
        const sc = code.charCodeAt(i);
        if (sc === 92) { i += 2; continue; }
        if (sc === q) { i++; break; }
        i++;
      }
      continue;
    }
    const isStart = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
    if (isStart) {
      const st = i;
      i++;
      while (i < len) {
        const ic = code.charCodeAt(i);
        if ((ic >= 65 && ic <= 90) || (ic >= 97 && ic <= 122) || (ic >= 48 && ic <= 57) || ic === 95 || ic === 36) {
          i++;
        } else {
          break;
        }
      }
      const id = code.slice(st, i);
      const replacement = renameMap.get(id);
      if (replacement !== undefined) {
        const prevIsDot = st > 0 && code.charCodeAt(st - 1) === 46;
        const prevIsSpread = prevIsDot && st >= 3 && code.charCodeAt(st - 2) === 46 && code.charCodeAt(st - 3) === 46;
        // Also avoid renaming property keys like `foo: number` inside interfaces/object types.
        let j = i;
        while (j < len && (code[j] === ' ' || code[j] === '\t')) j++;
        const nextIsPropColon = (code[j] === ':' || (code[j] === '?' && code[j + 1] === ':')) &&
          // Don't skip top-level `declare const name: T` or `function f(name: T)` where `prev` is keyword.
          !/(?:^|[\s{;])(?:const|let|var|class|interface|type|enum|function|namespace|readonly|public|protected|private|static|abstract)\s+$/.test(code.slice(Math.max(0, st - 32), st));
        if ((!prevIsDot || prevIsSpread) && !nextIsPropColon) {
          out += code.slice(lastCopy, st) + replacement;
          lastCopy = i;
        }
      }
      continue;
    }
    i++;
  }
  if (lastCopy === 0) return code;
  return out + code.slice(lastCopy);
}

function stripExportPrefix(stmt, keepDeclare) {
  let s = stmt.replace(/^export\s+/, '');
  if (keepDeclare && /^(?:const|let|var|function|class|abstract\s+class|enum|const\s+enum|namespace)\b/.test(s)) {
    s = `declare ${s}`;
  }
  return s;
}

function parseDtsModule(filePath, dtsCode, fileMap) {
  const stmts = splitDtsStatements(dtsCode);
  const externalImports = []; // { spec, kind: 'named'|'ns'|'default', isType, items?, local? }
  const internalImports = []; // { target, kind, items?, local? }
  const reExports = [];       // { target, kind: 'named'|'star'|'ns', isType, items?, alias? }
  const localExports = [];    // { local, exported, isType }
  const decls = [];           // { name, exported, raw, kind }

  for (const stmt of stmts) {
    // 1. import statement
    const impNamed = /^import\s+(type\s+)?\{([^{}]+)\}\s*from\s*["']([^"']+)["']\s*;?$/.exec(stmt);
    if (impNamed) {
      const isType = !!impNamed[1];
      const spec = impNamed[3];
      const items = impNamed[2].split(',').map(s => s.trim()).filter(Boolean).map(part => {
        const m = /^(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
        return m ? { isType: !!m[1], imported: m[2], local: m[3] || m[2] } : null;
      }).filter(Boolean);
      const resolved = resolveModuleSpec(filePath, spec, fileMap);
      if (resolved) internalImports.push({ target: resolved, kind: 'named', isType, items });
      else externalImports.push({ spec, kind: 'named', isType, items });
      continue;
    }
    const impNs = /^import\s+(type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']\s*;?$/.exec(stmt);
    if (impNs) {
      const isType = !!impNs[1];
      const local = impNs[2];
      const spec = impNs[3];
      const resolved = resolveModuleSpec(filePath, spec, fileMap);
      if (resolved) internalImports.push({ target: resolved, kind: 'ns', isType, local });
      else externalImports.push({ spec, kind: 'ns', isType, local });
      continue;
    }
    const impDef = /^import\s+(type\s+)?([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']\s*;?$/.exec(stmt);
    if (impDef) {
      const isType = !!impDef[1];
      const local = impDef[2];
      const spec = impDef[3];
      const resolved = resolveModuleSpec(filePath, spec, fileMap);
      if (resolved) internalImports.push({ target: resolved, kind: 'default', isType, local });
      else externalImports.push({ spec, kind: 'default', isType, local });
      continue;
    }

    // 2. export ... from "..."
    const expStarNs = /^export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']\s*;?$/.exec(stmt);
    if (expStarNs) {
      const alias = expStarNs[1];
      const spec = expStarNs[2];
      const resolved = resolveModuleSpec(filePath, spec, fileMap);
      if (resolved) reExports.push({ target: resolved, kind: 'ns', alias });
      else decls.push({ name: null, exported: true, raw: stmt, kind: 'passthrough' });
      continue;
    }
    const expStar = /^export\s+\*\s+from\s*["']([^"']+)["']\s*;?$/.exec(stmt);
    if (expStar) {
      const spec = expStar[1];
      const resolved = resolveModuleSpec(filePath, spec, fileMap);
      if (resolved) reExports.push({ target: resolved, kind: 'star' });
      else decls.push({ name: null, exported: true, raw: stmt, kind: 'passthrough' });
      continue;
    }
    const expNamedFrom = /^export\s+(type\s+)?\{([^{}]+)\}\s*from\s*["']([^"']+)["']\s*;?$/.exec(stmt);
    if (expNamedFrom) {
      const isType = !!expNamedFrom[1];
      const spec = expNamedFrom[3];
      const items = expNamedFrom[2].split(',').map(s => s.trim()).filter(Boolean).map(part => {
        const m = /^(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
        return m ? { isType: !!m[1], imported: m[2], exported: m[3] || m[2] } : null;
      }).filter(Boolean);
      const resolved = resolveModuleSpec(filePath, spec, fileMap);
      if (resolved) reExports.push({ target: resolved, kind: 'named', isType, items });
      else decls.push({ name: null, exported: true, raw: stmt, kind: 'passthrough' });
      continue;
    }

    // 3. export { ... }; (local re-export)
    const expLocal = /^export\s+(type\s+)?\{([^{}]*)\}\s*;?$/.exec(stmt);
    if (expLocal) {
      const isType = !!expLocal[1];
      const inner = expLocal[2].trim();
      if (inner) {
        for (const part of inner.split(',')) {
          const t = part.trim();
          if (!t) continue;
          const m = /^(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(t);
          if (m) localExports.push({ isType: isType || !!m[1], local: m[2], exported: m[3] || m[2] });
        }
      }
      continue;
    }

    // 4. Declaration statement
    const declMatch = /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/.exec(stmt);
    const isExported = /^export\s+/.test(stmt);
    decls.push({
      name: declMatch ? declMatch[2] : null,
      exported: isExported,
      raw: stmt,
      kind: declMatch ? declMatch[1] : 'other',
    });
  }

  return { filePath, externalImports, internalImports, reExports, localExports, decls };
}

function discoverGraph(entry, fileMap) {
  const normalizedEntry = fileMap ? normalizeVirtualPath(entry) : toPosix(path.resolve(entry));
  const visited = new Set();
  const order = []; // post-order (dependencies before dependents)
  const sources = new Map();

  function visit(file) {
    if (visited.has(file)) return;
    visited.add(file);
    const raw = readSource(file, fileMap);
    if (raw === undefined) {
      throw new Error(`Cannot resolve module: ${file}`);
    }
    sources.set(file, raw);
    const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
    const relSpecs = extractRelativeSpecifiers(text);
    for (const spec of relSpecs) {
      const resolved = resolveModuleSpec(file, spec, fileMap);
      if (resolved) visit(resolved);
    }
    order.push(file);
  }

  visit(normalizedEntry);
  return { entry: normalizedEntry, order, sources };
}

function assembleBundle(entry, order, dtsByFile, fileMap) {
  const modules = new Map();
  for (const file of order) {
    modules.set(file, parseDtsModule(file, dtsByFile.get(file), fileMap));
  }

  // 1. Collect & merge external bare imports across all bundled modules.
  const extNamed = new Map(); // spec -> Map<imported, { local, isType }>
  const extNs = new Map();    // spec -> { local, isType }
  const extDef = new Map();   // spec -> { local, isType }
  const reservedNames = new Set();

  for (const file of order) {
    const mod = modules.get(file);
    for (const imp of mod.externalImports) {
      if (imp.kind === 'named') {
        let bucket = extNamed.get(imp.spec);
        if (!bucket) { bucket = new Map(); extNamed.set(imp.spec, bucket); }
        for (const it of imp.items) {
          const key = `${it.imported}:${it.local}`;
          if (!bucket.has(key)) {
            bucket.set(key, { imported: it.imported, local: it.local, isType: imp.isType || it.isType });
          } else if (!(imp.isType || it.isType)) {
            bucket.get(key).isType = false;
          }
          reservedNames.add(it.local);
        }
      } else if (imp.kind === 'ns') {
        if (!extNs.has(imp.spec)) extNs.set(imp.spec, { local: imp.local, isType: imp.isType });
        reservedNames.add(imp.local);
      } else if (imp.kind === 'default') {
        if (!extDef.has(imp.spec)) extDef.set(imp.spec, { local: imp.local, isType: imp.isType });
        reservedNames.add(imp.local);
      }
    }
  }

  // 2. Determine which modules are encapsulated via `export * as ns from './sub'` at entry.
  const nsTargets = new Map(); // targetFile -> Set<alias>
  const entryMod = modules.get(entry);
  for (const re of entryMod.reExports) {
    if (re.kind === 'ns') {
      if (!nsTargets.has(re.target)) nsTargets.set(re.target, new Set());
      nsTargets.get(re.target).add(re.alias);
    }
  }

  // 3. Assign globally unique output names to each module's declarations (resolving collisions deterministically).
  const usedGlobalNames = new Set(reservedNames);
  const symbolGlobalName = new Map(); // `${file}#${declName}` -> globalName
  const moduleRenameMap = new Map();  // file -> Map<localName, globalName>

  // First pass: give entry's own exported declarations priority for their original names.
  const allocateName = (preferred) => {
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

  // Reserve entry's direct exports first, then dependencies in deterministic order.
  const allocOrder = [entry, ...order.filter(f => f !== entry)];
  for (const file of allocOrder) {
    const mod = modules.get(file);
    const rmap = new Map();
    moduleRenameMap.set(file, rmap);
    if (nsTargets.has(file) && file !== entry) continue;
    for (const d of mod.decls) {
      if (!d.name) continue;
      const gname = allocateName(d.name);
      symbolGlobalName.set(`${file}#${d.name}`, gname);
      if (gname !== d.name) rmap.set(d.name, gname);
    }
  }

  // Resolve export name in a module (following re-export chains with cycle guard).
  const resolveExportGlobal = (file, exportName, seen = new Set()) => {
    const key = `${file}#${exportName}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (symbolGlobalName.has(key)) return symbolGlobalName.get(key);
    const mod = modules.get(file);
    if (!mod) return null;
    for (const le of mod.localExports) {
      if (le.exported === exportName) {
        const direct = symbolGlobalName.get(`${file}#${le.local}`);
        if (direct) return direct;
      }
    }
    for (const re of mod.reExports) {
      if (re.kind === 'named') {
        for (const it of re.items) {
          if (it.exported === exportName) {
            return resolveExportGlobal(re.target, it.imported, seen);
          }
        }
      } else if (re.kind === 'star') {
        const found = resolveExportGlobal(re.target, exportName, seen);
        if (found) return found;
      }
    }
    return null;
  };

  // Second pass: wire internal imports in each module to the target's allocated global name.
  for (const file of order) {
    const mod = modules.get(file);
    const rmap = moduleRenameMap.get(file);
    for (const imp of mod.internalImports) {
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          const targetGlobal = resolveExportGlobal(imp.target, it.imported);
          if (targetGlobal && targetGlobal !== it.local) {
            rmap.set(it.local, targetGlobal);
          }
        }
      }
    }
  }

  // 4. Determine public exports of the entry module.
  const entryPublicExports = new Map(); // exportedName -> globalName
  for (const d of entryMod.decls) {
    if (d.exported && d.name) {
      entryPublicExports.set(d.name, symbolGlobalName.get(`${entry}#${d.name}`) || d.name);
    }
  }
  for (const le of entryMod.localExports) {
    const g = resolveExportGlobal(entry, le.exported) || moduleRenameMap.get(entry).get(le.local) || le.local;
    entryPublicExports.set(le.exported, g);
  }
  const collectStarExports = (file, seen = new Set()) => {
    if (seen.has(file)) return;
    seen.add(file);
    const mod = modules.get(file);
    if (!mod) return;
    for (const d of mod.decls) {
      if (d.exported && d.name && !entryPublicExports.has(d.name)) {
        entryPublicExports.set(d.name, symbolGlobalName.get(`${file}#${d.name}`) || d.name);
      }
    }
    for (const le of mod.localExports) {
      if (!entryPublicExports.has(le.exported)) {
        const g = resolveExportGlobal(file, le.exported);
        if (g) entryPublicExports.set(le.exported, g);
      }
    }
    for (const re of mod.reExports) {
      if (re.kind === 'star') collectStarExports(re.target, seen);
      else if (re.kind === 'named') {
        for (const it of re.items) {
          if (!entryPublicExports.has(it.exported)) {
            const g = resolveExportGlobal(re.target, it.imported);
            if (g) entryPublicExports.set(it.exported, g);
          }
        }
      }
    }
  };
  for (const re of entryMod.reExports) {
    if (re.kind === 'named') {
      for (const it of re.items) {
        const g = resolveExportGlobal(re.target, it.imported);
        if (g) entryPublicExports.set(it.exported, g);
      }
    } else if (re.kind === 'star') {
      collectStarExports(re.target);
    }
  }

  // 5. Emit final bundled `.d.ts`.
  const chunks = [];

  // External imports (deterministic sorted order by specifier).
  const allSpecs = Array.from(new Set([...extNamed.keys(), ...extNs.keys(), ...extDef.keys()])).sort();
  for (const spec of allSpecs) {
    if (extDef.has(spec)) {
      const d = extDef.get(spec);
      chunks.push(`import ${d.isType ? 'type ' : ''}${d.local} from ${JSON.stringify(spec)};`);
    }
    if (extNs.has(spec)) {
      const n = extNs.get(spec);
      chunks.push(`import ${n.isType ? 'type ' : ''}* as ${n.local} from ${JSON.stringify(spec)};`);
    }
    if (extNamed.has(spec)) {
      const items = Array.from(extNamed.get(spec).values());
      const allType = items.every(it => it.isType);
      const rendered = items.map(it => {
        const prefix = !allType && it.isType ? 'type ' : '';
        return it.imported === it.local ? `${prefix}${it.imported}` : `${prefix}${it.imported} as ${it.local}`;
      });
      chunks.push(`import ${allType ? 'type ' : ''}{ ${rendered.join(', ')} } from ${JSON.stringify(spec)};`);
    }
  }

  // Encapsulated namespace re-exports (`export * as ns from './sub'`).
  const emittedDirectExports = new Set();
  for (const [targetFile, aliases] of nsTargets.entries()) {
    const subMod = modules.get(targetFile);
    const bodyLines = subMod.decls.map(d => {
      const stripped = stripExportPrefix(d.raw, false).replace(/^declare\s+/, '');
      return `    export ${stripped}`;
    });
    for (const alias of aliases) {
      chunks.push(`export declare namespace ${alias} {\n${bodyLines.join('\n')}\n}`);
      emittedDirectExports.add(alias);
    }
  }

  // Declarations from all non-namespace modules in dependency order.
  for (const file of order) {
    if (nsTargets.has(file) && file !== entry) continue;
    const mod = modules.get(file);
    const rmap = moduleRenameMap.get(file);
    for (const d of mod.decls) {
      if (d.kind === 'passthrough') {
        chunks.push(d.raw);
        continue;
      }
      const gname = d.name ? symbolGlobalName.get(`${file}#${d.name}`) : null;
      const rewritten = rewriteIdentifiers(d.raw, rmap);
      const isPublicDirect = gname && entryPublicExports.get(gname) === gname && !emittedDirectExports.has(gname);
      if (isPublicDirect) {
        let line = rewritten;
        if (!/^export\s+/.test(line)) line = `export ${line}`;
        chunks.push(line);
        emittedDirectExports.add(gname);
      } else {
        chunks.push(stripExportPrefix(rewritten, true));
      }
    }
  }

  // Trailing `export { ... }` for renamed/re-exported public symbols not emitted inline.
  const trailingExports = [];
  for (const [exportedName, globalName] of entryPublicExports.entries()) {
    if (emittedDirectExports.has(exportedName)) continue;
    if (exportedName === globalName) trailingExports.push(exportedName);
    else trailingExports.push(`${globalName} as ${exportedName}`);
  }
  if (trailingExports.length > 0) {
    chunks.push(`export { ${trailingExports.join(', ')} };`);
  }

  return chunks.join('\n') + '\n';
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
  const { entry, order, sources } = discoverGraph(options.entry, fileMap);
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
  const code = assembleBundle(entry, order, dtsByFile, fileMap);
  return { code, files: order, diagnostics: [] };
}

async function bundleDeclarations(options) {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarations requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources } = discoverGraph(options.entry, fileMap);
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
  const code = assembleBundle(entry, order, dtsByFile, fileMap);
  return { code, files: order, diagnostics: [] };
}

module.exports = { bundleDeclarations, bundleDeclarationsSync };
