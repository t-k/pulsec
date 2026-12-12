'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { compile } = require('./compiler.cjs');

function readConfig(file) {
  let ts;
  try { ts = require('typescript'); }
  catch { throw new Error('Reading tsconfig requires the optional typescript peer. Alternatively pass files explicitly.'); }
  const format = d => ts.flattenDiagnosticMessageText(d.messageText, '\n');
  const config = ts.getParsedCommandLineOfConfigFile(file, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(format(d)); },
  });
  if (config.errors.length) throw new Error(config.errors.map(format).join('\n'));
  const options = {};
  const unsupported = [];
  const mappings = {
    target: value => {
      const target = ts.ScriptTarget[value]?.toLowerCase();
      if (/^es(201[5-9]|202[0-5]|next)$/.test(target)) return target;
    },
    module: value => ({
      CommonJS: 'cjs', Preserve: 'preserve', ES2015: 'esm', ES2020: 'esm', ES2022: 'esm', ESNext: 'esm',
    })[ts.ModuleKind[value]],
    jsx: value => ({ React: 'classic', ReactJSX: 'automatic', Preserve: 'preserve' })[ts.JsxEmit[value]],
  };
  for (const [key, value] of Object.entries(config.options)) {
    if (key === 'configFilePath' || value === undefined) continue;
    if (['sourceMap', 'experimentalDecorators', 'emitDecoratorMetadata', 'useDefineForClassFields'].includes(key)) {
      options[key] = value;
    } else if (Object.hasOwn(mappings, key) && mappings[key](value) !== undefined) {
      options[key] = mappings[key](value);
    } else unsupported.push(key);
  }
  return { files: config.fileNames.filter(f => !/\.d\.[cm]?ts$/i.test(f) && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f)), options, unsupported };
}

function createProject({ cwd = process.cwd(), tsconfig, files, compilerOptions, cacheDir } = {}) {
  const root = path.resolve(cwd);
  const absolute = file => path.resolve(root, file);
  const config = tsconfig ? readConfig(absolute(tsconfig)) : { files: [], options: {}, unsupported: [] };
  const opts = { ...config.options, ...compilerOptions };
  if (cacheDir !== undefined) opts.cacheDir = cacheDir;
  if (opts.cacheDir !== undefined) opts.cacheDir = absolute(opts.cacheDir);
  const members = new Set((files ?? config.files).map(absolute));
  const edits = new Map();
  const output = new Map();
  let disposed = false;
  let stats = { compiled: 0, reused: 0 };
  function check() {
    if (disposed) throw new Error('Project is disposed');
  }
  function emit(file, source) {
    const existing = output.get(file);
    if (existing && (typeof source === 'string' ? source === existing.source :
        Buffer.isBuffer(existing.source) && source.equals(existing.source))) {
      stats.reused++;
      return structuredClone(existing.result);
    }
    const result = { ...compile(source, { ...opts, file }), file };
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

function doctor(options) {
  const project = createProject({ ...options, compilerOptions: { details: true } });
  return project.build().then(results => {
    let native = false;
    try { native = !!require('./compiler-addon.cjs').openModuleAddon(); } catch {}
    const engines = {};
    const diagnostics = [];
    const fallbackFiles = [];
    for (const r of results) {
      const engine = r.details?.engine ?? r.backend;
      engines[engine] = (engines[engine] || 0) + 1;
      if (r.details?.fallback) fallbackFiles.push(r.file);
      diagnostics.push(...r.diagnostics);
    }
    return {
      native, files: results.length, engines, fallbackFiles, diagnostics,
      fallbackRate: fallbackFiles.length / Math.max(1, results.length),
      unsupportedOptions: project.unsupportedOptions,
      recommendedConcurrency: Math.min(32, require('node:os').availableParallelism(), Math.max(1, results.length)),
    };
  }).finally(() => project.dispose());
}

module.exports = { createProject, doctor };
