'use strict';

import type { CompileDiagnostic } from '../index.js';

const { tryLoadTypeScript } = require('./ts-loader.cjs') as {
  tryLoadTypeScript: () => {
    ts: TsCompatModule | null;
    error: (Error & { code?: string }) | null;
  };
};

interface TsNodeLike {
  getStart: (tree: TsSourceFileLike) => number;
  end: number;
  isExportEquals?: boolean;
  isTypeOnly?: boolean;
  moduleReference?: unknown;
  expression?: { escapedText?: string; getStart: (tree: TsSourceFileLike) => number };
}

interface TsSourceFileLike {
  statements: TsNodeLike[];
}

interface TsDiagLike {
  code: number;
  category: number;
  messageText: string | Record<string, unknown>;
  start?: number;
  length?: number;
}

interface TsCompatModule {
  version?: string;
  ScriptTarget: Record<string, unknown>;
  ModuleKind: Record<string, unknown>;
  JsxEmit: Record<string, unknown>;
  ModuleDetectionKind: { Force: unknown };
  DiagnosticCategory: Record<number, string>;
  ScriptKind: { TS: unknown };
  isExportAssignment: (node: TsNodeLike) => boolean;
  isImportEqualsDeclaration: (node: TsNodeLike) => boolean;
  isExternalModuleReference: (node: unknown) => boolean;
  isExpressionStatement: (node: TsNodeLike) => boolean;
  isIdentifier: (node: unknown) => boolean;
  flattenDiagnosticMessageText: (msg: string | Record<string, unknown>, newLine: string) => string;
  transpileModule: (
    source: string,
    options: Record<string, unknown>,
  ) => { outputText: string; sourceMapText?: string; diagnostics: TsDiagLike[] };
  createSourceFile: (
    fileName: string,
    source: string,
    target: unknown,
    setParentNodes: boolean,
    scriptKind: unknown,
  ) => TsSourceFileLike;
  forEachChild: <T>(node: TsNodeLike | TsSourceFileLike, cb: (child: TsNodeLike) => T) => T;
}

interface TransformOptions {
  file: string;
  target: string;
  outputModule: 'preserve' | 'esm' | 'cjs';
  jsx: 'automatic' | 'classic' | 'preserve';
  sourceMap: boolean;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
  useDefineForClassFields?: boolean;
  verifyExports?: boolean;
  verbatimModuleSyntax?: boolean;
}

interface CompatOutput {
  backend: 'typescript';
  code: string;
  sourceMap: Record<string, unknown> | null;
  diagnostics: CompileDiagnostic[];
}

const extensions = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

function invalidModuleSyntax(ts: TsCompatModule, file: string, diagnostics: CompileDiagnostic[]) {
  return () => (tree: TsSourceFileLike): TsSourceFileLike => {
    for (const statement of tree.statements) {
      const assignment = ts.isExportAssignment(statement) && statement.isExportEquals;
      const requireImport = ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly &&
        ts.isExternalModuleReference(statement.moduleReference);
      if (!assignment && !requireImport) continue;
      diagnostics.push({
        file,
        code: 'INCOMPATIBLE_MODULE_SYNTAX',
        severity: 'error',
        message: 'An ECMAScript module cannot emit a TypeScript import = require() or export = declaration',
        start: statement.getStart(tree),
        end: statement.end,
      });
    }
    return tree;
  };
}

function commonJsError(code: string, file: string): CompileDiagnostic | null {
  try {
    // The Function constructor reads the same grammar as Node's compile function, which for some invalid
    // texts ends the process while it decorates the error with the source line.
    // An interpreter line is read as a comment, as it is at the start of a file.
    new Function('exports', 'require', 'module', '__filename', '__dirname', code.startsWith('#!') ? '//' + code : code);
    return null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { file, code: 'INVALID_COMMONJS_OUTPUT', severity: 'error', message: error.message, start: 0, end: 0 };
  }
}

function transform(
  source: string,
  {
    file,
    target,
    outputModule,
    jsx,
    sourceMap,
    experimentalDecorators = false,
    emitDecoratorMetadata = false,
    useDefineForClassFields = undefined,
    verifyExports = true,
    verbatimModuleSyntax = true,
  }: TransformOptions,
  verifyRuntimeExports: (output: CompatOutput, file: string) => unknown,
  fail: (backend: string, diagnostics: CompileDiagnostic[]) => unknown,
): unknown {
  const loaded = tryLoadTypeScript();
  if (!loaded.ts) {
    return fail('typescript', [{
      file,
      code: loaded.error?.code || 'TYPESCRIPT_REQUIRED',
      severity: 'error',
      message: loaded.error?.message || 'This input requires the optional peer dependency "typescript". Install it with: npm install typescript',
      start: 0,
      end: 0,
    }]);
  }
  const ts = loaded.ts;
  const scriptTarget = target === 'esnext' ? ts.ScriptTarget.ESNext :
    ts.ScriptTarget[target === 'es6' ? 'ES2015' : target.toUpperCase()];
  if (scriptTarget === undefined) {
    return fail('typescript', [{
      file,
      code: 'UNSUPPORTED_TARGET',
      severity: 'error',
      message: `Target "${target}" is not supported by the installed TypeScript ${ts.version}`,
      start: 0,
      end: 0,
    }]);
  }
  const extraDiagnostics: CompileDiagnostic[] = [];
  const compilerFile = file.replace(/\.[cm]([jt]s)$/i, '.$1');
  let result: { outputText: string; sourceMapText?: string; diagnostics: TsDiagLike[] };
  try {
    result = ts.transpileModule(source, {
      fileName: compilerFile,
      reportDiagnostics: true,
      transformers: outputModule === 'esm' ? { before: [invalidModuleSyntax(ts, file, extraDiagnostics)] } : undefined,
      compilerOptions: {
        target: scriptTarget,
        module: { preserve: ts.ModuleKind.Preserve, esm: ts.ModuleKind.ESNext, cjs: ts.ModuleKind.CommonJS }[outputModule],
        jsx: { automatic: ts.JsxEmit.ReactJSX, classic: ts.JsxEmit.React, preserve: ts.JsxEmit.Preserve }[jsx],
        verbatimModuleSyntax,
        // The file is handed over under a plain extension, so a module extension has to be stated: an .mts file
        // without imports or exports is still a module and receives no "use strict".
        ...(/\.m[jt]s$/i.test(file) ? { moduleDetection: ts.ModuleDetectionKind.Force } : {}),
        ...(experimentalDecorators ? { experimentalDecorators: true, emitDecoratorMetadata } : {}),
        ...(useDefineForClassFields !== undefined ? { useDefineForClassFields } : {}),
        sourceMap,
        inlineSources: sourceMap,
      },
    });
  } catch (error) {
    // TypeScript's printer fails on some inputs it should reject, such as `return o?.c.#f`. That is an error
    // in the source for this compiler, not an exception for its caller.
    // Its recursive parser can also run out of stack on very long lists, and with CommonJS output it fails
    // inside its own code on an import declaration that it means to report (a TypeError from typescript.js).
    const internal = error instanceof TypeError && /[\\/]typescript[\\/]lib[\\/]/.test(String(error.stack).split('\n')[1] ?? '');
    if (!(error instanceof Error) || !(error instanceof RangeError || /^Debug Failure/.test(error.message) || internal)) throw error;
    return fail('typescript', [{
      file,
      code: 'TYPESCRIPT_FAILURE',
      severity: 'error',
      message: `TypeScript could not print this source: ${error.message.split('\n')[0]}`,
      start: 0,
      end: 0,
    }]);
  }
  const diagnostics: CompileDiagnostic[] = result.diagnostics.map(diagnostic => ({
    file,
    code: diagnostic.code,
    severity: ts.DiagnosticCategory[diagnostic.category].toLowerCase() as CompileDiagnostic['severity'],
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    start: diagnostic.start ?? 0,
    end: (diagnostic.start ?? 0) + (diagnostic.length ?? 0),
  }));
  diagnostics.push(...extraDiagnostics);
  if (diagnostics.some(diagnostic => diagnostic.severity === 'error')) return fail('typescript', diagnostics);
  const map = result.sourceMapText ? JSON.parse(result.sourceMapText) as Record<string, unknown> : null;
  if (map) {
    const name = (require('./compiler-maps.cjs') as { baseName: (f: string) => string }).baseName(file);
    map.sources = [name];
    map.file = name.replace(extensions, jsx === 'preserve' && /x$/i.test(name) ? '.jsx' :
      outputModule === 'cjs' && /\.c[jt]s$/i.test(name) ? '.cjs' :
        /\.m[jt]s$/i.test(name) && outputModule !== 'cjs' ? '.mjs' : '.js');
  }
  const code = map ? result.outputText.replace(/\/\/# sourceMappingURL=[^\r\n]*$/, '') : result.outputText;
  if (outputModule === 'cjs' && !(jsx === 'preserve' && /x$/i.test(file))) {
    const error = commonJsError(code, file);
    if (error) return fail('typescript', [...diagnostics, error]);
  }
  const output: CompatOutput = { backend: 'typescript', code, sourceMap: map, diagnostics };
  return outputModule === 'cjs' || !verifyExports ? output : verifyRuntimeExports(output, file);
}

function hasSplitDeclare(source: string, code: string | null | undefined): boolean {
  const leading = /\bdeclare(?=[^\S\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|\/[/*]))/g;
  const trivia = /(?:\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[^]*?\*\/)*/y;
  const declaration = /(?:const|let|var|class|function|enum|namespace|module|type|interface|abstract|global)\b/y;
  const offsets = new Set<number>();
  for (const { index } of source.matchAll(leading)) {
    if (code?.startsWith('declare', index)) continue;
    trivia.lastIndex = index + 'declare'.length;
    const match = trivia.exec(source);
    if (!match || !/[\r\n\u2028\u2029]/.test(match[0])) continue;
    declaration.lastIndex = trivia.lastIndex;
    if (declaration.test(source)) offsets.add(index);
  }
  if (!offsets.size) return false;

  // Raw matches can be inside erased comments or template-literal types.
  const loaded = tryLoadTypeScript();
  if (!loaded.ts) return true;
  const ts = loaded.ts;
  const tree = ts.createSourceFile('context.ts', source, ts.ScriptTarget.ESNext, false, ts.ScriptKind.TS);
  function check(node: TsNodeLike): boolean {
    if (ts.isExpressionStatement(node) && ts.isIdentifier(node.expression) &&
        node.expression!.escapedText === 'declare' && offsets.has(node.expression!.getStart(tree))) return true;
    return ts.forEachChild(node, check);
  }
  return !!check(tree as unknown as TsNodeLike);
}

exports.transform = transform;
exports.hasSplitDeclare = hasSplitDeclare;
