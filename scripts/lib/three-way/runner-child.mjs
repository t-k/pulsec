/**
 * Child process that executes JS jobs and prints one JSON line per job (NDJSON), so that a hang or a crash
 * loses only the remaining jobs. Usage: node runner-child.mjs <jobs.json>
 *
 * Protocol for generated programs:
 *   - `globalThis.__obs.log` is a fresh array per job: modules push evaluation-order events to it.
 *   - `globalThis.__obs.traps` is a fresh array per job: Proxy traps and getters push
 *     `{ m: <module>, t: <trap>, k: <key>, at: <log length at the time> }` to it (see trap-contract.mjs).
 *   - The entry sets `globalThis.__fz` to the result (a value or a promise).
 *
 * Job kinds:
 *   esm         import(file); exports = the module namespace
 *   cjs-host    require(file); exports = module.exports
 *   cjs-empty   run the file's code as a CommonJS body in an empty vm context
 *   iife-host   vm.runInThisContext(code): a classic script, not wrapped in a function
 *   iife-empty  vm.runInContext(code) in an empty context
 *   cjs-entry   require(file) of an original CommonJS entry; exports are not observed
 *   program     run a minifier test program in a fresh vm context
 *   analyzer    import a module source from a data: URL and count calls to instrumented globals
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { canon, setOwn } from './judge.mjs';

const require = createRequire(import.meta.url);
let unhandled = 0;
process.on('unhandledRejection', () => { unhandled++; });
process.on('uncaughtException', () => { unhandled++; });

const HIDDEN_EXPORT_KEYS = new Set(['__esModule']);

function exportsOf(obj) {
  // A script bundle with no exports defines no global: the same as an empty namespace.
  if (obj == null) return {};
  if (typeof obj !== 'object' && typeof obj !== 'function') return { $t: 'non-object', v: canon(obj) };
  const out = {};
  let keys;
  try { keys = Object.keys(obj); } catch (err) { return { $t: 'throws', name: String(err?.name) }; }
  for (const k of keys.sort()) {
    if (HIDDEN_EXPORT_KEYS.has(k)) continue;
    let v;
    try { v = obj[k]; } catch (err) { setOwn(out, k, { $t: 'throws', name: String(err?.name) }); continue; }
    setOwn(out, k, canon(v));
  }
  return out;
}

function errName(err) {
  try { return String(err?.name ?? typeof err); } catch { return 'Unknown'; }
}

// Kept for reports only; never compared (engine messages name renamed bindings).
function errMessage(err) {
  try { return String(err?.message ?? err).split('\n')[0].slice(0, 200); } catch { return ''; }
}

const tick = () => new Promise((r) => setImmediate(r));

async function settle(getResult, timeoutMs) {
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(() => r({ timeout: true }), timeoutMs); });
  try {
    const res = await Promise.race([
      Promise.resolve().then(getResult).then((value) => ({ value }), (err) => ({ err })),
      timeout,
    ]);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function runJsJob(job) {
  const timeoutMs = job.timeoutMs ?? 3000;
  const before = new Set(Object.getOwnPropertyNames(globalThis));
  globalThis.__obs = { log: [], traps: [] };
  delete globalThis.__fz;
  let ctx = null;
  let exportsOfJob = () => null;
  const obs = { phase: 'ok', error: null, value: null, exports: null, log: [], traps: [] };
  const logArr = () => (ctx ? ctx.__obs?.log : globalThis.__obs?.log) ?? [];
  const trapArr = () => (ctx ? ctx.__obs?.traps : globalThis.__obs?.traps) ?? [];
  try {
    try {
      if (job.kind === 'esm') {
        const ns = await import(pathToFileURL(job.file).href);
        exportsOfJob = () => ns;
      } else if (job.kind === 'cjs-host' || job.kind === 'cjs-entry') {
        const m = require(job.file);
        exportsOfJob = () => m;
      } else if (job.kind === 'cjs-empty') {
        ctx = vm.createContext({});
        vm.runInContext('globalThis.__obs = { log: [], traps: [] };', ctx);
        const mod = vm.runInContext('({ exports: {} })', ctx);
        const fn = vm.runInContext(`(function (module, exports) {\n${fs.readFileSync(job.file, 'utf8')}\n})`, ctx, { filename: job.file, timeout: timeoutMs });
        fn(mod, mod.exports);
        exportsOfJob = () => mod.exports;
      } else if (job.kind === 'iife-host') {
        vm.runInThisContext(fs.readFileSync(job.file, 'utf8'), { filename: job.file, timeout: timeoutMs });
        exportsOfJob = () => (job.globalName ? globalThis[job.globalName] : null);
      } else if (job.kind === 'iife-empty') {
        ctx = vm.createContext({});
        vm.runInContext('globalThis.__obs = { log: [], traps: [] };', ctx);
        vm.runInContext(fs.readFileSync(job.file, 'utf8'), ctx, { filename: job.file, timeout: timeoutMs });
        exportsOfJob = () => (job.globalName ? ctx[job.globalName] : null);
      } else {
        throw new Error(`unknown job kind ${job.kind}`);
      }
    } catch (err) {
      obs.phase = err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'timeout' : 'load';
      obs.error = obs.phase === 'timeout' ? 'Timeout' : errName(err);
      obs.message = errMessage(err);
      obs.log = canon(Array.from(logArr()));
      obs.traps = canon(Array.from(trapArr()));
      return obs;
    }
    const res = await settle(() => (ctx ? ctx.__fz : globalThis.__fz), timeoutMs);
    await tick();
    if (res.timeout) {
      obs.phase = 'timeout';
      obs.error = 'Timeout';
    } else if ('err' in res) {
      obs.phase = 'run';
      obs.error = errName(res.err);
      obs.message = errMessage(res.err);
    } else {
      obs.value = canon(res.value);
    }
    // Snapshot the log before reading exports: reading may run getters.
    obs.log = canon(Array.from(logArr()));
    obs.traps = canon(Array.from(trapArr()));
    if (job.kind !== 'cjs-entry' && job.observeExports !== false) {
      obs.exports = exportsOf(exportsOfJob());
    }
    return obs;
  } finally {
    for (const k of Object.getOwnPropertyNames(globalThis)) {
      if (!before.has(k)) { try { delete globalThis[k]; } catch { /* non-configurable */ } }
    }
  }
}

/* ---- analyzer oracle: instrumented globals, as in the analyzer attack harness ---- */
const aState = { effects: 0, loaded: new Set() };
const bump = () => { aState.effects++; };
function installAnalyzerGlobals() {
  Object.assign(globalThis, {
    f: bump, g: bump, tag: bump, register: bump,
    Foo: class Foo { constructor() { bump(); } },
    x0: { m: bump, [Symbol.iterator]: function* () { bump(); } },
    y: 1, T: 1, U: 1,
    __dep: (id) => { aState.loaded.add(id); },
  });
  Object.defineProperty(globalThis, 'sink', { configurable: true, get: () => 0, set: bump });
}
let analyzerInstalled = false;
let depCounter = 0;

async function runAnalyzerJob(job) {
  if (!analyzerInstalled) { installAnalyzerGlobals(); analyzerInstalled = true; }
  const id = ++depCounter;
  const spec = `data:text/javascript,globalThis.__dep(${id})`;
  const source = job.source.replaceAll('DEP', JSON.stringify(spec));
  aState.effects = 0;
  let ns;
  try {
    // A unique trailing comment: the same source imported twice would otherwise come from the module cache
    // without running again (no effects observed).
    ns = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(`${source}\n/*${id}*/`));
  } catch (err) {
    return { phase: 'load', error: errName(err), source, spec };
  }
  await tick();
  await tick();
  return { phase: 'ok', exports: Object.keys(ns).sort(), effects: aState.effects, loaded: aState.loaded.has(id), source, spec };
}

/* ---- minifier programs: a fresh vm context per run ---- */
function wrapProgram(kind, code) {
  if (kind === 'body') return `(function(){${code}\n})()`;
  if (kind === 'module') return `"use strict"; (function(){${code}\n})(); R_`;
  return code;
}

async function runProgramJob(job) {
  let script;
  try {
    script = new vm.Script(wrapProgram(job.programKind, job.code));
  } catch (err) {
    return { phase: 'syntax', error: errName(err) };
  }
  try {
    let v = script.runInNewContext({}, { timeout: job.timeoutMs ?? 300 });
    if (v && typeof v.then === 'function') {
      const res = await settle(() => v, job.asyncTimeoutMs ?? 300);
      if (res.timeout) return { phase: 'timeout' };
      if ('err' in res) return { phase: 'run', error: errName(res.err) };
      v = res.value;
    }
    return { phase: 'ok', value: canon(v) };
  } catch (err) {
    if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { phase: 'timeout' };
    return { phase: 'run', error: errName(err) };
  }
}

const jobs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
for (const job of jobs) {
  let obs;
  try {
    if (job.kind === 'analyzer') obs = await runAnalyzerJob(job);
    else if (job.kind === 'program') obs = await runProgramJob(job);
    else obs = await runJsJob(job);
  } catch (err) {
    obs = { phase: 'harness', error: errName(err), message: String(err?.message ?? err) };
  }
  process.stdout.write(JSON.stringify({ id: job.id, obs }) + '\n');
}
process.stdout.write(JSON.stringify({ done: true, unhandled }) + '\n');
process.exit(0);
