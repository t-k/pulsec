'use strict';

import type { CompileResult } from '../index.js';

// Import elision for `verbatimModuleSyntax: false`. TypeScript then drops an imported name that no value position
// reads, and the whole declaration when no name is left. This works on the emitted JavaScript, where the types are
// already gone, and blanks what it drops, so line numbers, columns and an existing source map stay valid. A source
// that cannot be decided this way goes to TypeScript.

type Token = {
  type: 'tpl' | 'punc' | 'str' | 'regex' | 'id' | 'num';
  value: string;
  start: number;
  end: number;
  afterDot?: boolean;
};

interface Binding {
  local: string;
  start: number;
  end: number;
}

interface ImportDeclaration {
  first: number; // index of the `import` token
  last: number; // index of the last token, with its `;`
  bindings: Binding[];
  // `, * as b` or `, { b }` behind a default import: without its names the comma and the braces go too.
  second: { start: number; end: number } | null;
}

const { tokenizeJs, collectShadowedSpans } = require('./compiler-commonjs-scope.cjs') as {
  tokenizeJs: (text: string) => Token[] | null;
  collectShadowedSpans: (text: string, names: Set<string>) => Map<string, [number, number][]> | null;
};

const isPunc = (token: Token | undefined, value: string): boolean => token?.type === 'punc' && token.value === value;
const isId = (token: Token | undefined, value?: string): boolean =>
  token?.type === 'id' && (value === undefined || token.value === value);

// Names in a re-export refer to the source module, while a local export reads its bindings.
function readReExport(tokens: Token[], at: number): number {
  let i = at + 1;
  if (isId(tokens[i], 'type')) i++;
  if (isPunc(tokens[i], '{')) {
    while (i < tokens.length && !isPunc(tokens[i], '}')) i++;
    i++;
  } else if (isPunc(tokens[i], '*')) {
    i++;
    if (isId(tokens[i], 'as')) i += 2;
  } else return -1;
  return readSource(tokens, i);
}

// Returns the index of the last token of `from "x" with { ... };` whose `from` is `tokens[at]`, or -1.
function readSource(tokens: Token[], at: number): number {
  if (!isId(tokens[at], 'from') || tokens[at + 1]?.type !== 'str') return -1;
  let i = at + 1;
  if (isId(tokens[i + 1], 'with') && isPunc(tokens[i + 2], '{')) {
    i += 2;
    while (i < tokens.length && !isPunc(tokens[i], '}')) i++;
    if (i >= tokens.length) return -1;
  }
  return isPunc(tokens[i + 1], ';') ? i + 1 : i;
}

// Reads the import declaration whose `import` is `tokens[at]`. Returns null for `import()`, `import.meta`, an import
// without a clause, and every form this does not know, which then stays as it is.
function readImport(tokens: Token[], at: number): ImportDeclaration | null {
  const bindings: Binding[] = [];
  let i = at + 1;
  let expectMore = false;
  if (isId(tokens[i]) && !isPunc(tokens[i + 1], '(') && (isId(tokens[i + 1], 'from') || isPunc(tokens[i + 1], ','))) {
    const comma = isPunc(tokens[i + 1], ',');
    bindings.push({ local: tokens[i].value, start: tokens[i].start, end: tokens[comma ? i + 1 : i].end });
    expectMore = comma;
    i += comma ? 2 : 1;
  }
  const hasDefault = bindings.length > 0;
  if (!hasDefault || expectMore) {
    if (isPunc(tokens[i], '*')) {
      if (!isId(tokens[i + 1], 'as') || !isId(tokens[i + 2])) return null;
      bindings.push({ local: tokens[i + 2].value, start: tokens[i].start, end: tokens[i + 2].end });
      i += 3;
    } else if (isPunc(tokens[i], '{')) {
      i++;
      while (!isPunc(tokens[i], '}')) {
        const start = tokens[i]?.start;
        if (!isId(tokens[i]) && tokens[i]?.type !== 'str') return null;
        const renamed = isId(tokens[i + 1], 'as') && isId(tokens[i + 2]);
        if (!renamed && !isId(tokens[i])) return null;
        const name = tokens[renamed ? i + 2 : i];
        i += renamed ? 3 : 1;
        const comma = isPunc(tokens[i], ',');
        bindings.push({ local: name.value, start, end: comma ? tokens[i].end : name.end });
        if (comma) i++;
        else if (!isPunc(tokens[i], '}')) return null;
      }
      i++;
    } else return null;
  }
  const last = readSource(tokens, i);
  if (last < 0) return null;
  const second = hasDefault && expectMore ? { start: tokens[at + 2].start, end: tokens[i - 1].end } : null;
  return { first: at, last, bindings, second };
}

// `A` in `{ A: 1 }` and `{ b, A: 1 }` is a key (or a label), and in `case b, A:` it is a value.
function isKey(tokens: Token[], at: number): boolean {
  if (!isPunc(tokens[at + 1], ':')) return false;
  if (isPunc(tokens[at - 1], '{')) return true;
  if (!isPunc(tokens[at - 1], ',')) return false;
  let depth = 0;
  for (let i = at - 2; i >= 0 && at - i < 4096; i--) {
    const token = tokens[i];
    if (isId(token, 'case') && depth === 0) return false;
    if (token.type !== 'punc') continue;
    if (token.value === '}' || token.value === ')' || token.value === ']') depth++;
    else if (token.value === '{' || token.value === '(' || token.value === '[' || token.value === '${') {
      if (depth === 0) return token.value === '{';
      depth--;
    }
  }
  return false;
}

// The names of fields and methods, which stand in a class body in front of any `=`. Without a semicolon the names
// behind an initializer count as part of it.
function memberNames(tokens: Token[]): Set<number> {
  const names = new Set<number>();
  const open: { body: boolean; value: boolean }[] = [];
  const heads: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const { type, value, afterDot } = tokens[i];
    const inner = open.at(-1);
    if (type === 'id') {
      if (inner?.body && !inner.value) {
        if (!isPunc(tokens[i - 1], '@')) names.add(i);
      } else if (value === 'class' && !afterDot && !isPunc(tokens[i + 1], ':') && !isPunc(tokens[i + 1], '(')) heads.push(open.length); // not `{ class() {} }`
    } else if (type !== 'punc') continue;
    else if (value === '{' || value === '(' || value === '[' || value === '${') {
      const body = value === '{' && heads.at(-1) === open.length;
      if (body) heads.pop();
      open.push({ body, value: false });
    } else if (value === '}' || value === ')' || value === ']') {
      open.pop();
      while (heads.length > 0 && heads[heads.length - 1] > open.length) heads.pop();
    } else if (inner?.body) {
      if (value === ';') inner.value = false;
      else if (value.startsWith('=')) inner.value = true;
    }
  }
  return names;
}

// Whether a statement that starts with this token would continue an expression in front of it without a semicolon.
function joinsPrevious(token: Token | undefined): boolean {
  return token?.type === 'tpl' || token?.type === 'regex' ||
    (token?.type === 'punc' && ['(', '[', '${', '+', '-', '/', '/=', '*'].includes(token.value));
}

function blank(code: string, start: number, end: number): string {
  return code.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' ');
}

// Returns the code without the imports that nothing reads, or null when it cannot be read with certainty.
// With `marked`, a file that loses its last import and export keeps `export {}` and so stays a module.
function elideUnusedImports(code: string, marked = true): string | null {
  if (!code.includes('import') && !code.includes('from')) return code;
  if (!/\b(?:import|from)\b/.test(code)) return code;
  const all = tokenizeJs(code);
  // A backslash outside of a literal spells an identifier with an escape, which may name an import. The tokenizer
  // does not join letters outside ASCII to a name either.
  if (all === null || all.some(token => token.type === 'punc' && (token.value === '\\' || /[^\x00-\x7f\s]/.test(token.value)))) return null;
  const tokens = all.filter(token => !(token.type === 'punc' && /^\s$/.test(token.value)));

  const declarations: ImportDeclaration[] = [];
  const outside: number[] = [];
  let exported = false;
  let kept = false;
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'punc') {
      if (token.value === '{' || token.value === '(' || token.value === '[' || token.value === '${') depth++;
      else if (token.value === '}' || token.value === ')' || token.value === ']') depth--;
    }
    if (depth === 0 && token.type === 'id' && !token.afterDot) {
      if (token.value === 'export') {
        const last = readReExport(tokens, i);
        if (last >= 0) {
          // TypeScript drops an empty re-export left after erasing type specifiers.
          if (isPunc(tokens[i + 1], '{') && isPunc(tokens[i + 2], '}')) {
            declarations.push({ first: i, last, bindings: [], second: null });
          } else {
            exported = true;
            outside.push(last); // Keep the statement boundary for semicolon insertion.
          }
          i = last;
          continue;
        }
        exported = true;
      }
      if (token.value === 'import' && !isPunc(tokens[i + 1], '(') && !isPunc(tokens[i + 1], '.')) {
        const declaration = readImport(tokens, i);
        if (declaration !== null) {
          declarations.push(declaration);
          i = declaration.last;
          continue;
        }
        kept = true;
      }
    }
    outside.push(i);
  }
  if (declarations.length === 0) return code;

  const names = new Set(declarations.flatMap(declaration => declaration.bindings.map(binding => binding.local)));
  const members = memberNames(tokens);
  const read = new Map<string, Token[]>();
  for (const i of outside) {
    const token = tokens[i];
    if (token.type !== 'id' || token.afterDot) continue;
    // A direct eval can read any name.
    if (token.value === 'eval' && isPunc(tokens[i + 1], '(')) return code;
    if (!names.has(token.value)) continue;
    const next = tokens[i + 1];
    if (members.has(i) || isKey(tokens, i)) continue;
    // The exported name in `export { a as b }`.
    if (isId(tokens[i - 1], 'as') && (isPunc(next, ',') || isPunc(next, '}'))) continue;
    const uses = read.get(token.value);
    if (uses) uses.push(token);
    else read.set(token.value, [token]);
  }
  if (read.size > 0) {
    // A local binding of the same name hides the import. Without a certain answer every use counts. The scopes are
    // read without the imports, whose attributes look like a `with` statement.
    let body = '', from = 0;
    for (const { first, last } of declarations) {
      body += code.slice(from, tokens[first].start) + blank(code, tokens[first].start, tokens[last].end);
      from = tokens[last].end;
    }
    const shadowed = collectShadowedSpans(body + code.slice(from), new Set(read.keys()));
    if (shadowed !== null) {
      for (const [name, uses] of read) {
        const spans = shadowed.get(name) ?? [];
        if (spans.length > 0 && uses.every(use => spans.some(([start, end]) => use.start >= start && use.end <= end))) read.delete(name);
      }
    }
  }

  let out = '';
  let at = 0;
  const drop = (start: number, end: number, separate = false): void => {
    out += code.slice(at, start) + (separate ? blank(code, start, end - 1) + ';' : blank(code, start, end));
    at = end;
  };
  let before = -1; // index of the last token that stays in front of the declaration
  let next = 0;
  for (const { first, last, bindings, second } of declarations) {
    while (next < outside.length && outside[next] < first) before = outside[next++];
    const unused = bindings.filter(binding => !read.has(binding.local));
    if (unused.length === bindings.length) {
      // `f()`, an import and `(g)()` are three statements, and the first and the last must not become one call.
      drop(tokens[first].start, tokens[last].end, before >= 0 && !isPunc(tokens[before], ';') && joinsPrevious(tokens[last + 1]));
      continue;
    }
    before = last;
    kept = true;
    if (second !== null && read.has(bindings[0].local) && unused.length === bindings.length - 1) {
      drop(second.start, second.end);
      continue;
    }
    for (const binding of unused) drop(binding.start, binding.end);
  }
  if (at === 0) return code;
  out += code.slice(at);
  if (marked && !kept && !exported) out += (out.endsWith('\n') ? '' : '\n') + 'export {};\n';
  return out;
}

// `import a = require("a")` and `import a = N.b` are written as a declaration, whose use TypeScript has to decide.
const importAssignment = /(?:^|[;}\r\n\u2028\u2029]|\*\/)[^\S\r\n]*import\s+(?:type\s+)?[^\s'"({*;.,=]+\s*=/;

// Returns null when TypeScript has to compile the source.
function withoutUnusedImports(result: CompileResult, input: string | Uint8Array, jsx: unknown, marked: boolean): CompileResult | null {
  if (result.code === null || result.backend === 'typescript') return result;
  // JSX text in the output is no JavaScript to read.
  if (jsx === 'preserve') return null;
  if (typeof input === 'string') {
    if (!input.includes('import') && !result.code.includes('from')) return result;
    if (input.includes('import') && importAssignment.test(input)) return null;
  } else {
    const source = Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString();
    if (!source.includes('import') && !result.code.includes('from')) return result;
    if (source.includes('import') && importAssignment.test(source)) return null;
  }
  const code = elideUnusedImports(result.code, marked);
  if (code === null) return null;
  return code === result.code ? result : { ...result, code };
}

function compileWithoutUnusedImports(
  input: string | Uint8Array,
  options: Record<string, unknown>,
  compile: (input: string | Uint8Array, options: Record<string, unknown>, meta: { engine: string | null } | null) => CompileResult,
  meta: { engine: string | null } | null,
): CompileResult {
  if (options.verbatimModuleSyntax !== false) throw new TypeError('Expected boolean verbatimModuleSyntax option');
  if (options.mode === 'strip') throw new TypeError('verbatimModuleSyntax: false requires the transform mode');
  // Every pass has to see the same bytes, and shared memory may change between them.
  const stable = typeof input !== 'string' && ArrayBuffer.isView(input) && !(input.buffer instanceof ArrayBuffer) ?
    Buffer.from(new Uint8Array(input.buffer, input.byteOffset, input.byteLength)) : input;
  const result = compile(stable, options, meta);
  const file = typeof options.file === 'string' ? options.file : 'input.ts';
  // TypeScript keeps the imports of a JavaScript file. The router writes CommonJS, and has looked at the imports before.
  if (!/\.(?:m?ts|tsx)$/i.test(file) || options.module === 'cjs') return result;
  // Output that preserves the module syntax gets no mark, as it gets none for a file of type-only imports.
  const marked = options.module === 'esm' || /\.mts$/i.test(file);
  const elided = withoutUnusedImports(result, stable, /x$/i.test(file) ? options.jsx : undefined, marked);
  if (elided !== null) return elided;
  if (meta !== null) meta.engine = null;
  return (require('./compiler-routes.cjs') as {
    compileCompatibility: (input: string | Uint8Array, options: Record<string, unknown>) => CompileResult;
  }).compileCompatibility(stable, options);
}

exports.compileWithoutUnusedImports = compileWithoutUnusedImports;
exports.elideUnusedImports = elideUnusedImports;
exports.withoutUnusedImports = withoutUnusedImports;
