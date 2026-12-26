'use strict';

export interface SourceMapObject {
  version: 3;
  file: string;
  sourceRoot: string;
  sources: string[];
  names: string[];
  mappings: string;
  sourcesContent: string[];
}

interface CompilerMeta {
  engine: string | null;
}

type MappedFn = (input: string | Buffer, retry?: boolean) => [string, string] | undefined;

interface JsAddon {
  emitFastModuleMapped?: MappedFn;
  emitFastTsMapped?: MappedFn;
  emitFastTsxMapped?: MappedFn;
}

interface ModuleAddon {
  emitTypeScript?: (input: string | Buffer, flags: number) => string | [string, string] | null | undefined;
}

interface MappedCompileResult {
  backend: 'pulse';
  code: string;
  sourceMap: SourceMapObject | null;
  diagnostics: [];
}

let fastMapped: MappedFn | undefined;
let fastTsMapped: MappedFn | undefined;
let fastTsxMapped: MappedFn | undefined;
let fastMappedLoaded = false;

function baseName(file: string): string {
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  if (slash >= 0) return file.slice(slash + 1);
  return file.length >= 2 && file.charCodeAt(1) === 58 /* : */ &&
    ((file.charCodeAt(0) | 32) >= 97 && (file.charCodeAt(0) | 32) <= 122) ? file.slice(2) : file;
}

// A type-erased output keeps every byte position, so its map comes from one native scan.
// Lowered output, a byte order mark and unusual names take the router, which asks TypeScript.
function mappedTypeScript(
  input: string | Uint8Array,
  file: string,
  flags: number,
  addon: ModuleAddon,
  textAddon?: () => JsAddon,
  meta?: CompilerMeta | null,
  validatedName: boolean = false,
): MappedCompileResult | null | undefined {
  const name = baseName(file);
  const text = typeof input === 'string' ? input : Buffer.isBuffer(input) ? undefined : null;
  if (text === null) return undefined;
  const inputLen = text !== undefined ? text.length : (input as Buffer).byteLength;
  const isFastKind = flags === esm || flags === 0 || flags === 1;
  let fastFn: MappedFn | undefined;
  const loadFast = (): MappedFn | undefined => {
    if (!fastMappedLoaded) {
      try {
        // The entry passes its own loader, which finds the usual locations without a second file.
        const js = textAddon === undefined
          ? (require('./compiler-addon.cjs') as { openAddon: (name: string) => JsAddon }).openAddon('compiler-js.node')
          : textAddon();
        fastMapped = js.emitFastModuleMapped;
        fastTsMapped = js.emitFastTsMapped;
        fastTsxMapped = js.emitFastTsxMapped;
      } catch {
        fastMapped = undefined;
        fastTsMapped = undefined;
        fastTsxMapped = undefined;
      }
      fastMappedLoaded = true;
    }
    return flags === esm ? fastMapped : flags === 0 ? fastTsMapped : fastTsxMapped;
  };
  if (isFastKind && (flags === esm || inputLen >= 2048)) {
    fastFn = loadFast();
    const fast = fastFn?.(text ?? (input as Buffer));
    if (fast !== undefined) {
      if (meta != null) meta.engine = 'native-fast-strip';
      return {
        backend: 'pulse',
        code: fast[0],
        sourceMap: sourceMapObjectBase(name, fast[1], text ?? (input as Buffer).toString()),
        diagnostics: [],
      };
    }
  }
  if (!validatedName && (!/\.(?:m?ts|tsx)$/i.test(name) || /\.d\.m?ts$/i.test(name))) return undefined;
  if (text !== undefined && text.charCodeAt(0) === 0xFEFF) return undefined;
  if (text === undefined && input[0] === 0xEF) return undefined;
  const emit = addon.emitTypeScript;
  const result = emit === undefined ? undefined : emit(text ?? (input as Buffer), flags | 16);
  // The first fast call leaves small sources to the certified parser. What that declines is tried here.
  if (result == null) {
    if (isFastKind && flags !== esm) {
      const retryFn = fastFn ?? loadFast();
      const fast = retryFn?.(text ?? (input as Buffer), true);
      if (fast !== undefined) {
        if (meta != null) meta.engine = 'native-fast-strip';
        return {
          backend: 'pulse',
          code: fast[0],
          sourceMap: sourceMapObjectBase(name, fast[1], text ?? (input as Buffer).toString()),
          diagnostics: [],
        };
      }
    }
    return result;
  }
  const pair = result as [string, string];
  return {
    backend: 'pulse',
    code: pair[0],
    sourceMap: sourceMapObjectBase(name, pair[1], text ?? (input as Buffer).toString()),
    diagnostics: [],
  };
}

// The fields other than the mappings follow the map TypeScript writes for the same name.
function sourceMapObjectBase(
  name: string,
  mappings: string,
  text: string,
  preserveJsx: boolean = false,
  format: string = 'preserve',
): SourceMapObject {
  let outFile: string | undefined;
  if (!preserveJsx && format !== 'cjs') {
    if (name.endsWith('.mts')) outFile = name.slice(0, -4) + '.mjs';
    else if (name.endsWith('.ts')) outFile = name.slice(0, -3) + '.js';
    else if (name.endsWith('.tsx')) outFile = name.slice(0, -4) + '.js';
  }
  if (outFile === undefined) {
    const outExt = preserveJsx && /x$/i.test(name) ? '.jsx' :
      format === 'cjs' && /\.c[jt]s$/i.test(name) ? '.cjs' :
        /\.m[jt]s$/i.test(name) && format !== 'cjs' ? '.mjs' : '.js';
    outFile = name.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, outExt);
  }
  return {
    version: 3,
    file: outFile,
    sourceRoot: '',
    sources: [name],
    names: [],
    mappings,
    sourcesContent: [text],
  };
}

function sourceMapObject(
  file: string,
  mappings: string,
  text: string,
  preserveJsx: boolean = false,
  format: string = 'preserve',
): SourceMapObject {
  return sourceMapObjectBase(baseName(file), mappings, text, preserveJsx, format);
}

// The source kinds and flags of the entry (src/compiler.cjs).
const classic = 4, esm = 2, script = 8;

// An option spelled out with its default value selects the same route as an omitted one. A module format of esm
// and a source map have native routes of their own. Returns undefined for everything the router has to decide.
function compileExplicit(
  input: string | Uint8Array,
  options: Record<string, unknown>,
  compile: (input: string | Uint8Array, options: Record<string, unknown> | undefined, meta?: CompilerMeta | null) => unknown,
  sourceKind: (file: string) => number,
  moduleAddon: () => ModuleAddon,
  textAddon: () => JsAddon,
  meta?: CompilerMeta | null,
): unknown {
  const name = options.file;
  const jsx = options.jsx;
  const format = options.module;
  const map = options.sourceMap;
  // The decorator options are the router's to read.
  if (options.experimentalDecorators !== undefined || options.emitDecoratorMetadata !== undefined ||
      options.useDefineForClassFields !== undefined) return undefined;
  if (options.mode !== undefined && options.mode !== 'transform' || options.target !== undefined && options.target !== 'esnext' ||
      map !== undefined && typeof map !== 'boolean' || name !== undefined && typeof name !== 'string' ||
      jsx !== undefined && jsx !== 'automatic' && jsx !== 'classic' ||
      format !== undefined && format !== 'preserve' && format !== 'esm') return undefined;
  const file = name === undefined ? 'input.ts' : name;
  const kind = sourceKind(file);
  if (map !== true && (format !== 'esm' || kind === (script | esm))) {
    // Every option has its default value, or names the module format that an .mjs name already implies,
    // so the default call gives the same result. Preserve fallback policy for the router.
    const fallback = options.fallback;
    const verbatimModuleSyntax = options.verbatimModuleSyntax;
    return compile(
      input,
      name === undefined && jsx === undefined && fallback === undefined && verbatimModuleSyntax === undefined ? undefined :
        { file, jsx, fallback, verbatimModuleSyntax },
      meta,
    );
  }
  if (kind < 0 || kind >= script) return undefined;
  const flags = kind | (jsx === 'classic' ? classic : 0) | (format === 'esm' ? esm : 0);
  if (map === true) return mappedTypeScript(input, file, flags, moduleAddon(), textAddon, meta, true);
  const source = Buffer.isBuffer(input) ? input : typeof input === 'string' && input.isWellFormed() ? input : null;
  const emit = source === null ? undefined : moduleAddon().emitTypeScript;
  const code = source === null || emit === undefined ? undefined : emit(source, flags);
  if (code === null) return null;
  return code === undefined ? undefined : { backend: 'pulse', code, sourceMap: null, diagnostics: [] };
}

exports.baseName = baseName;
exports.compileExplicit = compileExplicit;
exports.mappedTypeScript = mappedTypeScript;
exports.sourceMapObject = sourceMapObject;
