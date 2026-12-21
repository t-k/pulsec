import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { coldSource, simdSource } from './native-simd-source.mts';

function spawnAsync(cmd, args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (error) => resolvePromise({ status: null, stdout, stderr, error }));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr, error: null }));
  });
}

async function runPool(tasks, limit = Math.max(1, availableParallelism())) {
  const results = new Array(tasks.length);
  let next = 0;
  const workerCount = Math.min(limit, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]();
    }
  }));
  return results;
}

const { values } = parseArgs({ options: {
  'scalar-scans': { type: 'boolean' },
  'audit-v8': { type: 'boolean' },
  'pgo': { type: 'boolean' },
  // Skip the ABI-independent addons (compiler.node, compiler-napi.node) when building additional ABIs.
  'abi-only': { type: 'boolean' },
  // The directory the addons are written to, in place of build/.
  'out': { type: 'string' },
} });
const usePgo = values.pgo || process.env.PULSEC_PGO === '1' || process.env.TMT_PGO === '1';

const _buildHere = dirname(fileURLToPath(import.meta.url));
const root = basename(dirname(_buildHere)) === 'dist' ? resolve(_buildHere, '..', '..') : resolve(_buildHere, '..');
const output = resolve(root, values.out ?? (values['audit-v8'] ? 'build/compiler-v8-audit' : 'build'));
// Extra flags for the links the C++ driver makes, such as -static-libstdc++ for a binary that is shipped.
const cxxLinkFlags = (process.env.PULSEC_CXX_LDFLAGS ?? '').split(' ').filter(Boolean);
const auditFlags = values['audit-v8'] ? ['-DTMT_AUDIT_V8'] : [];
const windows = process.platform === 'win32';
// Windows ships a tar that also reads zip archives. A shell's own tar may come first on the path.
const tar = windows ? resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe') : 'tar';

// Node.js for Windows ships neither its headers nor the import library that an addon links against.
// Both are fetched for the running release and held to the digests that the release publishes. A
// name in the cache appears by one rename, after the check, so that an interrupted or a concurrent
// build leaves nothing partial behind it.
function publish(partial, final) {
  try {
    renameSync(partial, final);
  } catch (error) {
    // Another build published the same verified content first.
    if (!existsSync(final)) throw error;
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
}

async function releaseFile(url) {
  const name = url.slice(url.indexOf('/v' + process.versions.node + '/') + process.versions.node.length + 3);
  const file = resolve(root, 'build/node-release/v' + process.versions.node, name);
  if (existsSync(file)) return file;
  const fetched = async from => {
    const response = await fetch(from);
    if (!response.ok) throw new Error(`${from}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const sums = (await fetched(new URL('SHASUMS256.txt', process.release.headersUrl))).toString('utf8');
  const expected = sums.split('\n').map(line => line.trim().split(/\s+/)).find(fields => fields[1] === name)?.[0];
  const bytes = await fetched(url);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (expected === undefined || digest !== expected) throw new Error(`${url}: SHA-256 ${digest} is not the published ${expected}`);
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}.partial`;
  writeFileSync(partial, bytes);
  publish(partial, file);
  return file;
}

async function releaseHeaders() {
  const archive = await releaseFile(process.release.headersUrl);
  const unpacked = resolve(dirname(archive), 'headers');
  if (!existsSync(unpacked)) {
    const partial = `${unpacked}.${process.pid}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    // A relative name: a tar that reads C: as a remote host is on some Windows paths.
    const extracted = spawnSync(tar, ['-xzf', '../' + archive.slice(dirname(archive).length + 1)], { cwd: partial, encoding: 'utf8' });
    if (extracted.status !== 0) {
      rmSync(partial, { recursive: true, force: true });
      throw new Error(extracted.stderr || extracted.error?.message);
    }
    publish(partial, unpacked);
  }
  return resolve(unpacked, 'node-v' + process.versions.node, 'include/node');
}

const headers = [
  process.env.PULSEC_NODE_INCLUDE,
  process.env.TMT_NODE_INCLUDE,
  process.env.npm_config_nodedir && resolve(process.env.npm_config_nodedir, 'include/node'),
  resolve(dirname(process.execPath), '../include/node'),
  '/opt/homebrew/include/node',
  '/usr/local/include/node',
  '/usr/include/node',
].find(path => path && existsSync(resolve(path, 'node_api.h'))) ?? (windows ? await releaseHeaders() : undefined);
if (!headers) throw new Error('Set PULSEC_NODE_INCLUDE (or npm_config_nodedir) to the directory containing node_api.h');

const macOS = process.platform === 'darwin';
const compiler = process.env.CC ?? (macOS ? '/usr/bin/clang' : windows ? 'clang' : 'cc');
const cpp = process.env.CXX ?? (macOS ? '/usr/bin/clang++' : windows ? 'clang++' : 'c++');
// Windows: the MSVC ABI that Node.js and V8 are built with, the C runtime linked in so that the
// addon needs no redistributable, and no -fPIC, which that target does not take.
const position = windows ? [] : ['-fPIC'];
const platform = windows ? [`--target=${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`,
  '-fms-runtime-lib=static', '-D_CRT_SECURE_NO_WARNINGS', '-DNOMINMAX',
  // The MSVC standard library refuses a clang older than the one it was released with. A builder
  // whose pair is known to work says so; the refusal is not lifted for pairs nobody has tried.
  ...(process.env.PULSEC_ALLOW_STL_MISMATCH === '1' ? ['-D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH'] : [])] : [];
const nodeLibrary = windows ? process.env.PULSEC_NODE_LIB ?? await releaseFile(process.release.libUrl) : undefined;
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(resolve(output, '.compiler-'));
try {
  let shared = macOS ? ['-bundle', '-undefined', 'dynamic_lookup', '-Wl,-dead_strip'] : ['-shared'];
  if (windows) {
    // The imports from node.exe are delayed and resolved against the running executable.
    const hook = resolve(scratch, 'win-delay-load.o');
    const hooked = spawnSync(compiler, [...platform, '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-c',
      'native/runtime/win_delay_load.c', '-o', hook], { cwd: root, encoding: 'utf8' });
    if (hooked.status !== 0) throw new Error(hooked.stderr || hooked.error?.message);
    shared = ['-shared', '-fuse-ld=lld', '-Wl,/delayload:node.exe', hook, nodeLibrary, '-ldelayimp'];
  }
  const cpuFlags = process.env.TMT_NATIVE_CPU === '1' && macOS && process.arch === 'arm64' ? ['-mcpu=native'] : [];
  const validator = resolve(scratch, 'validate-js.o');
  const validatorSources = ['-std=c++20', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    ...auditFlags, '-isystem', headers, 'native/compiler/validate-js.cc'];
  const fastStripObj = resolve(scratch, 'fast-strip.o');
  const fastStripArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/fast-strip.c', '-o', fastStripObj];
  const dtsObj = resolve(scratch, 'dts.o');
  const dtsArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/dts.c', '-o', dtsObj];
  const dtsBatchObj = resolve(scratch, 'dts-batch.o');
  const dtsBatchArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime', '-I', 'native/compiler',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/dts-batch.c', '-o', dtsBatchObj];
  const analyzerObj = resolve(scratch, 'analyzer.o');
  const analyzerArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime', '-I', 'native/compiler',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/analyzer.c', '-o', analyzerObj];
  const minifierObj = resolve(scratch, 'minifier.o');
  const minifierArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime', '-I', 'native/compiler',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/minifier.c', '-o', minifierObj];
  const cssObj = resolve(scratch, 'css.o');
  const cssArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime', '-I', 'native/compiler',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/css.c', '-o', cssObj];
  const bundlerParseObj = resolve(scratch, 'bundler-parse.o');
  const bundlerParseArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime', '-I', 'native/compiler',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/bundler-parse.c', '-o', bundlerParseObj];
  const bundlerObj = resolve(scratch, 'bundler.o');
  const bundlerArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-I', 'native/runtime', '-I', 'native/compiler',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    '-c', 'native/compiler/bundler.c', '-o', bundlerObj];
  // Build the F*/Pulse Translation Validator strictly unpatched (no coldSource/simdSource rewriting).
  const validatorObj = resolve(scratch, 'validator.o');
  const validatorArgs = ['-std=c11', '-O3', ...cpuFlags, ...position, ...platform, '-fvisibility=hidden',
    '-Wall', '-Wextra', '-Werror', '-Wno-parentheses', '-I', 'native/runtime', '-I', 'native/compiler/generated/validator',
    '-c', 'native/compiler/generated/validator/TmtPulseValidator.c', '-o', validatorObj];

  // Stage 1: Compile all independent C/C++ object files in parallel across all available CPU cores.
  const [checked, fastStripBuilt, dtsBuilt, dtsBatchBuilt, analyzerBuilt, minifierBuilt, cssBuilt, bundlerParseBuilt, bundlerBuilt, validatorBuilt] =
    await runPool([
      () => spawnAsync(cpp, [...validatorSources, '-c', '-o', validator], { cwd: root }),
      () => spawnAsync(compiler, fastStripArgs, { cwd: root }),
      () => spawnAsync(compiler, dtsArgs, { cwd: root }),
      () => spawnAsync(compiler, dtsBatchArgs, { cwd: root }),
      () => spawnAsync(compiler, analyzerArgs, { cwd: root }),
      () => spawnAsync(compiler, minifierArgs, { cwd: root }),
      () => spawnAsync(compiler, cssArgs, { cwd: root }),
      () => spawnAsync(compiler, bundlerParseArgs, { cwd: root }),
      () => spawnAsync(compiler, bundlerArgs, { cwd: root }),
      () => spawnAsync(compiler, validatorArgs, { cwd: root }),
    ]);
  // A build that must ship the V8 addons says so; otherwise a failure here leaves them out.
  if ((values['audit-v8'] || windows || process.env.PULSEC_REQUIRE_V8_ADDONS === '1') && checked.status !== 0) {
    throw new Error((checked.stderr || checked.error?.message) + (/STL1000/.test(checked.stderr ?? '') ?
      '\nThis clang is older than the MSVC standard library expects. Update LLVM, or set PULSEC_ALLOW_STL_MISMATCH=1 to build with this pair.' : ''));
  }
  for (const res of [fastStripBuilt, dtsBuilt, dtsBatchBuilt, analyzerBuilt, minifierBuilt, cssBuilt, bundlerParseBuilt, bundlerBuilt, validatorBuilt]) {
    if (res.status !== 0) throw new Error(res.stderr || res.error?.message);
  }
  const pthreadFlag = (!windows && !macOS) ? ['-pthread'] : [];
  const napiModuleFlags = ['-I', 'native/compiler/generated/validator', fastStripObj, dtsObj, dtsBatchObj, analyzerObj, minifierObj, cssObj, bundlerParseObj, bundlerObj, validatorObj, ...pthreadFlag];
  const moduleFlags = [
    ...(checked.status === 0 ? ['-DTMT_V8_VALIDATOR', ...auditFlags, validator] : []),
    ...napiModuleFlags,
  ];
  const binaries = [
    ...(!values['abi-only'] ? ['compiler.node'] : []),
    ...(!values['abi-only'] && !values['audit-v8'] ? ['compiler-napi.node'] : []),
    'compiler-module.node',
  ];
  const javascript = 'compiler-js.node';
  if (checked.status === 0) {
    const fastStripLto = resolve(scratch, 'fast-strip-lto.o');
    const fsLto = spawnSync(compiler, ['-flto', ...fastStripArgs.slice(0, -1), fastStripLto], { cwd: root, encoding: 'utf8' });
    const fsObjForJs = fsLto.status === 0 ? fastStripLto : fastStripObj;
    const jsPgoArgs = [];
    const jsIncFlags = ['-I', 'native/compiler', '-I', 'native/runtime',
      ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : [])];
    if (usePgo && !values['audit-v8']) {
      const jsProfRaw = resolve(scratch, 'js.profraw');
      const jsProfData = resolve(scratch, 'js.profdata');
      const jsInstOut = resolve(scratch, 'compiler-js-inst.node');
      const fsInstObj = resolve(scratch, 'fast-strip-inst.o');
      const fsInst = spawnSync(compiler, [...fastStripArgs.slice(0, -1), fsInstObj, '-fprofile-instr-generate=' + jsProfRaw], { cwd: root, encoding: 'utf8' });
      if (fsInst.status === 0) {
        const jsInstBuilt = spawnSync(cpp, [...validatorSources, ...shared, '-DTMT_JAVASCRIPT_ADDON',
          ...jsIncFlags, '-fprofile-instr-generate=' + jsProfRaw, fsInstObj, '-o', jsInstOut], { cwd: root, encoding: 'utf8' });
        if (jsInstBuilt.status === 0) {
          const jsTrain = `
            const fs = require('fs');
            const addon = { exports: {} };
            process.dlopen(addon, ${JSON.stringify(jsInstOut)});
            const fast = addon.exports.emitFastModule;
            const fastMap = addon.exports.emitFastModuleMapped;
            const fastTs = addon.exports.emitFastTs;
            if (fast && fs.existsSync('build/fable/corpora/as-mts.json')) {
              const rows = JSON.parse(fs.readFileSync('build/fable/corpora/as-mts.json', 'utf8'));
              for (let i = 0; i < rows.length; i++) {
                const b = Buffer.from(rows[i].source, 'base64');
                const s = b.toString('utf8');
                if (typeof fast(s) === 'string') {
                  for (let k = 0; k < 3; k++) { fast(s); fast(b); if (fastMap) fastMap(s); }
                }
              }
            }
            if (fastTs) {
              for (const f of [
                'build/compiler-upstream/official-oxc-transform-renderer.ts.json',
                'build/compiler-upstream/official-oxc-transform-parser.ts.json',
                'build/compiler-upstream/official-yuku-checker.ts.json',
              ]) {
                if (!fs.existsSync(f)) continue;
                const rows = JSON.parse(fs.readFileSync(f, 'utf8'));
                for (const r of rows) {
                  const b = Buffer.from(r.source, 'base64');
                  for (let k = 0; k < 3; k++) fastTs(b);
                }
              }
            }
            const fastTsx = addon.exports.emitFastTsx;
            if (fastTsx) {
              for (const f of [
                'build/compiler-upstream/official-oxc-transform-UserSettings.tsx.json',
                'build/compiler-upstream/official-oxc-transform-table.tsx.json',
                'build/compiler-upstream/official-swc-next-App.tsx.json',
              ]) {
                if (!fs.existsSync(f)) continue;
                const rows = JSON.parse(fs.readFileSync(f, 'utf8'));
                for (const r of rows) {
                  const b = Buffer.from(r.source, 'base64');
                  for (let k = 0; k < 15; k++) fastTsx(b);
                }
              }
            }
          `;
          const trained = spawnSync(process.execPath, ['-e', jsTrain], { cwd: root, encoding: 'utf8' });
          const profTool = macOS ? 'xcrun' : 'llvm-profdata';
          const profCmd = macOS ? ['llvm-profdata', 'merge', '-output=' + jsProfData, jsProfRaw] : ['merge', '-output=' + jsProfData, jsProfRaw];
          if (trained.status === 0 && existsSync(jsProfRaw) && spawnSync(profTool, profCmd, { cwd: root, encoding: 'utf8' }).status === 0) {
            const fsPgoObj = resolve(scratch, 'fast-strip-pgo.o');
            const fsPgo = spawnSync(compiler, ['-flto', ...fastStripArgs.slice(0, -1), fsPgoObj,
              '-fprofile-instr-use=' + jsProfData, '-Wno-profile-instr-out-of-date', '-Wno-profile-instr-unprofiled'], { cwd: root, encoding: 'utf8' });
            if (fsPgo.status === 0) {
              jsPgoArgs.push('-fprofile-instr-use=' + jsProfData, '-Wno-profile-instr-out-of-date', '-Wno-profile-instr-unprofiled');
            }
          }
        }
      }
    }
    const finalFsObj = jsPgoArgs.length ? resolve(scratch, 'fast-strip-pgo.o') : fsObjForJs;
    const jsArgs = [...validatorSources, ...shared, ...cxxLinkFlags, '-DTMT_JAVASCRIPT_ADDON',
      ...jsIncFlags, ...jsPgoArgs, finalFsObj, '-o', resolve(scratch, javascript)];
    const builtLto = spawnSync(cpp, ['-flto', ...jsArgs], { cwd: root, encoding: 'utf8' });
    const jsFallbackArgs = [...validatorSources, ...shared, ...cxxLinkFlags, '-DTMT_JAVASCRIPT_ADDON',
      ...jsIncFlags, fastStripObj, '-o', resolve(scratch, javascript)];
    const built = builtLto.status === 0 ? builtLto : spawnSync(cpp, jsFallbackArgs, { cwd: root, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(built.stderr || built.error?.message);
    binaries.push(javascript);
  }
  // The extracted parser is hundreds of small functions that pass their state by value. The default
  // inlining limits leave most of them as calls, which costs 20 to 30 percent of a pass.
  const clang = /clang/i.test(spawnSync(compiler, ['--version'], { encoding: 'utf8' }).stdout ?? '');
  const inlineThreshold = process.env.TMT_INLINE_THRESHOLD ?? '2000';
  const inlining = clang ? (macOS ? (inlineThreshold === 'default' ? [] : ['-mllvm', `-inline-threshold=${inlineThreshold}`, `-Wl,-mllvm,-inline-threshold=${inlineThreshold}`]) : []) :
    ['--param=inline-unit-growth=1000', '--param=max-inline-insns-single=6000', '--param=max-inline-insns-auto=600',
      '--param=large-function-growth=2000', '--param=large-unit-insns=400000', '--param=large-function-insns=20000'];
  const common = ['-std=c11', '-O3', ...cpuFlags, ...inlining, ...position, ...platform, '-fvisibility=hidden', '-Wall', '-Wextra', '-Werror',
    '-Wno-parentheses', '-I', headers, '-I', 'native/runtime',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    ...shared,
    'native/compiler/addon.c', 'native/compiler/lowering.c'];
  const targets = [
    ...(!values['abi-only'] ? [['compiler.node', ['-DTMT_DIRECT'], 'native/compiler/generated/direct']] : []),
    ...(!values['abi-only'] && !values['audit-v8'] ? [['compiler-napi.node', napiModuleFlags, 'native/compiler/generated']] : []),
    ['compiler-module.node', moduleFlags, 'native/compiler/generated'],
  ];
  const preparedSources = new Map();
  let srcIdx = 0;
  for (const [, , source] of targets) {
    if (!preparedSources.has(source)) {
      const subScratch = resolve(scratch, `gen-${srcIdx++}`);
      mkdirSync(subScratch, { recursive: true });
      preparedSources.set(source, simdSource(root, coldSource(root, source + '/Custard.c', subScratch), subScratch, values['scalar-scans']));
    }
  }
  let copyModuleFromNapi = false;
  const linkTasks = [];
  for (const [name, flags, source] of targets) {
    if (name === 'compiler-module.node' && checked.status !== 0 && !values['abi-only'] && !values['audit-v8']) {
      copyModuleFromNapi = true;
      continue;
    }
    const input = preparedSources.get(source);
    linkTasks.push(async () => {
      const pgoArgs = [];
      if (usePgo && clang && name === 'compiler-module.node') {
        const profRaw = resolve(scratch, 'compiler.profraw');
        const profData = resolve(scratch, 'compiler.profdata');
        const instOut = resolve(scratch, name);
        const instArgs = [...common, ...flags, '-fprofile-instr-generate=' + profRaw, '-I', source, input, '-o', instOut];
        const instBuilt = await spawnAsync(compiler, instArgs, { cwd: root });
        if (instBuilt.status === 0) {
          const trainCode = `
            const fs = require('fs');
            const addon = { exports: {} };
            process.dlopen(addon, ${JSON.stringify(instOut)});
            const emit = addon.exports.emitTypeScript;
            for (const f of [
              'build/compiler-upstream/official-oxc-transform-renderer.ts.json',
              'build/compiler-upstream/official-oxc-transform-table.tsx.json',
              'build/compiler-upstream/official-oxc-transform-UserSettings.tsx.json',
              'build/compiler-upstream/official-swc-next-App.tsx.json',
            ]) {
              if (!fs.existsSync(f)) continue;
              const rows = JSON.parse(fs.readFileSync(f, 'utf8'));
              for (const r of rows) {
                const b = Buffer.from(r.source, 'base64');
                const fl = /\\.tsx$/i.test(r.file) ? 1 : 0;
                for (let i = 0; i < 10; i++) emit(b, fl);
              }
            }
            if (fs.existsSync('build/fable/corpora/as-mts.json')) {
              const rows = JSON.parse(fs.readFileSync('build/fable/corpora/as-mts.json', 'utf8'));
              for (let i = 0; i < rows.length; i++) {
                const b = Buffer.from(rows[i].source, 'base64');
                if (typeof emit(b, 2) === 'string') {
                  for (let k = 0; k < 4; k++) emit(b, 2);
                }
              }
            }
          `;
          const trained = await spawnAsync(process.execPath, ['-e', trainCode], { cwd: root });
          const profTool = macOS ? 'xcrun' : 'llvm-profdata';
          const profCmd = macOS ? ['llvm-profdata', 'merge', '-output=' + profData, profRaw] : ['merge', '-output=' + profData, profRaw];
          if (trained.status === 0 && existsSync(profRaw) && (await spawnAsync(profTool, profCmd, { cwd: root })).status === 0) {
            pgoArgs.push('-fprofile-instr-use=' + profData, '-Wno-profile-instr-out-of-date', '-Wno-profile-instr-unprofiled');
          }
        }
      }
      const args = [...common, ...flags, ...pgoArgs, '-I', source, input, '-o', resolve(scratch, name)];
      const built = await spawnAsync(compiler, ['-flto', ...args], { cwd: root });
      if (built.error) throw built.error;
      const result = built.status === 0 ? built : await spawnAsync(compiler, args, { cwd: root });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(result.stderr || built.stderr);
    });
  }
  // Stage 2: Build all native .node addons in parallel across available CPU cores.
  await runPool(linkTasks);
  if (copyModuleFromNapi) {
    // Without V8 headers, compiler-module.node has the exact same inputs as compiler-napi.node.
    copyFileSync(resolve(scratch, 'compiler-napi.node'), resolve(scratch, 'compiler-module.node'));
  }
  for (const name of binaries) renameSync(resolve(scratch, name), resolve(output, name));
  if (checked.status !== 0) rmSync(resolve(output, javascript), { force: true });
  const dtsAssembleSrc = resolve(root, 'src/dts-assemble.cts');
  const dtsAssemblePkgDir = resolve(root, 'packages/dts/src');
  if (existsSync(dtsAssembleSrc) && existsSync(dtsAssemblePkgDir)) {
    copyFileSync(dtsAssembleSrc, resolve(dtsAssemblePkgDir, 'assemble-core.cts'));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
