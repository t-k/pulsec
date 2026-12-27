'use strict';

import type { CompileDiagnostic, CompileOptions, CompileResult } from '../index.js';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const { compile, snapshotCompileOptions } = require('./compiler.cjs') as {
  snapshotCompileOptions(options: Record<string, unknown>): Record<string, unknown>;
  compile: (source: string | Uint8Array, options?: CompileOptions) => CompileResult & {
    details?: { engine?: string; fallback?: boolean };
    backend?: string;
  };
};
const { loadTypeScript } = require('./ts-loader.cjs') as {
  loadTypeScript: () => { ts: TsProjectLike };
};

interface TsDiagnosticLike {
  messageText: string | { messageText: string; [key: string]: unknown };
}

interface TsParsedCommandLine {
  errors: TsDiagnosticLike[];
  options: Record<string, unknown>;
  fileNames: string[];
}

interface TsProjectLike {
  flattenDiagnosticMessageText: (msg: TsDiagnosticLike['messageText'], newLine: string) => string;
  getParsedCommandLineOfConfigFile: (
    file: string,
    options: Record<string, unknown>,
    host: Record<string, unknown>,
  ) => TsParsedCommandLine;
  sys: Record<string, unknown>;
  ScriptTarget: Record<string | number, string>;
  ModuleKind: Record<string | number, string>;
  JsxEmit: Record<string | number, string>;
}

interface ParsedProjectConfig {
  files: string[];
  options: Record<string, unknown>;
  unsupported: string[];
}

interface ProjectOptions {
  cwd?: string;
  tsconfig?: string;
  files?: string[];
  compilerOptions?: Record<string, unknown>;
  cacheDir?: string;
}

type ProjectCompileResult = CompileResult & {
  file: string;
  details?: { engine?: string; fallback?: boolean };
  backend?: string;
};

interface CachedProjectEntry {
  source: string | Buffer;
  result: ProjectCompileResult;
}

interface ProjectStats {
  compiled: number;
  reused: number;
}

interface ProjectInstance {
  unsupportedOptions: string[];
  readonly stats: ProjectStats;
  build: () => Promise<ProjectCompileResult[]>;
  update: (name: string, input: string | Uint8Array) => Promise<ProjectCompileResult>;
  remove: (name: string) => Promise<void>;
  dispose: () => Promise<void>;
}

interface DoctorReport {
  native: boolean;
  files: number;
  engines: Record<string, number>;
  fallbackFiles: string[];
  diagnostics: CompileDiagnostic[];
  fallbackRate: number;
  unsupportedOptions: string[];
  recommendedConcurrency: number;
}

function readConfig(file: string): ParsedProjectConfig {
  const { ts } = loadTypeScript();
  const format = (d: TsDiagnosticLike): string => ts.flattenDiagnosticMessageText(d.messageText, '\n');
  const config = ts.getParsedCommandLineOfConfigFile(file, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(d: TsDiagnosticLike) { throw new Error(format(d)); },
  });
  if (config.errors.length) throw new Error(config.errors.map(format).join('\n'));
  const options: Record<string, unknown> = {};
  const unsupported: string[] = [];
  const mappings: Record<string, (value: unknown) => string | undefined> = {
    target: value => {
      const target = ts.ScriptTarget[value as number]?.toLowerCase();
      if (target && /^es(201[5-9]|202[0-5]|next)$/.test(target)) return target;
      return undefined;
    },
    module: value => ({
      CommonJS: 'cjs', Preserve: 'preserve', ES2015: 'esm', ES2020: 'esm', ES2022: 'esm', ESNext: 'esm',
    } as Record<string, string | undefined>)[ts.ModuleKind[value as number]],
    jsx: value => ({
      React: 'classic', ReactJSX: 'automatic', Preserve: 'preserve',
    } as Record<string, string | undefined>)[ts.JsxEmit[value as number]],
  };
  for (const [key, value] of Object.entries(config.options)) {
    if (key === 'configFilePath' || value === undefined) continue;
    if (['sourceMap', 'experimentalDecorators', 'emitDecoratorMetadata', 'useDefineForClassFields', 'verbatimModuleSyntax'].includes(key)) {
      options[key] = value;
    } else if (Object.hasOwn(mappings, key) && mappings[key](value) !== undefined) {
      options[key] = mappings[key](value);
    } else unsupported.push(key);
  }
  return {
    files: config.fileNames.filter(f => !/\.d\.[cm]?ts$/i.test(f) && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f)),
    options,
    unsupported,
  };
}

function createProject({ cwd = process.cwd(), tsconfig, files, compilerOptions, cacheDir }: ProjectOptions = {}): ProjectInstance {
  const root = path.resolve(cwd);
  const absolute = (file: string): string => path.resolve(root, file);
  const config = tsconfig ? readConfig(absolute(tsconfig)) : { files: [], options: {}, unsupported: [] };
  const opts: Record<string, unknown> = { ...config.options, ...snapshotCompileOptions(compilerOptions ?? {}) };
  if (cacheDir !== undefined) opts.cacheDir = cacheDir;
  if (opts.cacheDir !== undefined) opts.cacheDir = absolute(opts.cacheDir as string);
  const members = new Set<string>((files ?? config.files).map(absolute));
  const edits = new Map<string, string | Buffer>();
  const output = new Map<string, CachedProjectEntry>();
  let disposed = false;
  let stats: ProjectStats = { compiled: 0, reused: 0 };
  function check(): void {
    if (disposed) throw new Error('Project is disposed');
  }
  function emit(file: string, source: string | Buffer): ProjectCompileResult {
    const existing = output.get(file);
    if (existing && (typeof source === 'string' ? source === existing.source :
        Buffer.isBuffer(existing.source) && source.equals(existing.source))) {
      stats.reused++;
      return structuredClone(existing.result);
    }
    const result: ProjectCompileResult = { ...compile(source, { ...opts, file } as CompileOptions), file };
    stats.compiled++;
    if (result.code !== null) output.set(file, { source, result: structuredClone(result) });
    else output.delete(file);
    return result;
  }
  return {
    unsupportedOptions: config.unsupported,
    get stats() { return { ...stats }; },
    async build() {
      check();
      stats = { compiled: 0, reused: 0 };
      return Array.from(members, file => emit(file, edits.get(file) ?? fs.readFileSync(file)));
    },
    async update(name, input) {
      check();
      const file = absolute(name);
      const source = typeof input === 'string' ? input : Buffer.from(input);
      stats = { compiled: 0, reused: 0 };
      const result = emit(file, source);
      members.add(file);
      edits.set(file, source);
      return result;
    },
    async remove(name) {
      check();
      const file = absolute(name);
      members.delete(file);
      edits.delete(file);
      output.delete(file);
    },
    async dispose() {
      disposed = true;
      members.clear();
      edits.clear();
      output.clear();
    },
  };
}

function doctor(options?: ProjectOptions): Promise<DoctorReport> {
  const project = createProject({ ...options, compilerOptions: { details: true } });
  return project.build().then(results => {
    let native = false;
    try { native = !!(require('./compiler-addon.cjs') as { openModuleAddon: () => unknown }).openModuleAddon(); } catch {}
    const engines: Record<string, number> = {};
    const diagnostics: CompileDiagnostic[] = [];
    const fallbackFiles: string[] = [];
    for (const r of results) {
      const engine = r.details?.engine ?? r.backend ?? 'unknown';
      engines[engine] = (engines[engine] || 0) + 1;
      if (r.details?.fallback) fallbackFiles.push(r.file);
      diagnostics.push(...r.diagnostics);
    }
    return {
      native,
      files: results.length,
      engines,
      fallbackFiles,
      diagnostics,
      fallbackRate: fallbackFiles.length / Math.max(1, results.length),
      unsupportedOptions: project.unsupportedOptions,
      recommendedConcurrency: Math.min(32, (require('node:os') as typeof import('node:os')).availableParallelism(), Math.max(1, results.length)),
    };
  }).finally(() => project.dispose());
}

module.exports = { createProject, doctor };
