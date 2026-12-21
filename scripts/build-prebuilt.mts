// Builds the prebuilt platform package for the machine this runs on: the Node-API addon once, and the
// addons that call V8 once per supported Node.js ABI, each against that release line's pinned headers.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  abiDependentAddons, abiIndependentAddons, addons, checkBinary, nodeAbis, packageFiles, packageManifest, packageName,
  prebuiltExecutables, targetPackageFiles, targets,
} from './prebuilt-targets.mts';

const { values } = parseArgs({ options: {
  // The directory that receives one directory per target.
  out: { type: 'string' },
} });
const root = fileURLToPath(new URL('..', import.meta.url));
// Windows ships a tar that also reads zip archives. A shell's own tar may come first on the path.
const tar = process.platform === 'win32' ? resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe') : 'tar';

const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

function hostTarget() {
  const libc = process.platform !== 'linux' ? undefined :
    process.report.getReport().header.glibcVersionRuntime === undefined ? 'musl' : 'glibc';
  const target = targets.find(target => target.os === process.platform && target.cpu === process.arch && target.libc === libc);
  if (!target) throw new Error(`No prebuilt target for ${process.platform} ${process.arch}${libc ? ' ' + libc : ''}`);
  return target;
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
}

async function pinned(url, digest) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Close each connection instead of reusing a keep-alive socket across a long synchronous compile.
      const response = await fetch(url, { headers: { connection: 'close' } });
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== digest) throw new Error(`${url}: SHA-256 ${actual} is not the pinned ${digest}`);
      return bytes;
    } catch (error) {
      lastError = error;
      if (attempt === 3) throw lastError;
    }
  }
}

// Returns the include directory of a release's headers. A directory named by the pinned digest holds
// only what an archive of that digest unpacked to: it appears by one rename after the unpacking.
async function nodeHeaders({ version, headers, modules }) {
  const cache = resolve(root, 'build/node-headers');
  const verified = resolve(cache, headers);
  if (!existsSync(verified)) {
    const archive = await pinned(`https://nodejs.org/dist/v${version}/node-v${version}-headers.tar.gz`, headers);
    const partial = `${verified}.${process.pid}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    writeFileSync(resolve(partial, 'headers.tar.gz'), archive);
    try {
      // A relative name: a tar that reads C: as a remote host is on some Windows paths.
      run(tar, ['-xzf', 'headers.tar.gz'], { cwd: partial });
      rmSync(resolve(partial, 'headers.tar.gz'));
      renameSync(partial, verified);
    } finally {
      rmSync(partial, { recursive: true, force: true });
    }
  }
  const include = resolve(verified, `node-v${version}/include/node`);
  const declared = /^#define NODE_MODULE_VERSION (\d+)$/m.exec(readFileSync(resolve(include, 'node_version.h'), 'utf8'))?.[1];
  if (declared !== modules) throw new Error(`Node.js ${version} has ABI ${declared}, not ${modules}`);
  return include;
}

// Returns the import library of a release that Windows addons link against, named by its pinned digest.
async function nodeLibrary({ version, libraries }) {
  const digest = libraries[process.arch];
  const file = resolve(root, 'build/node-headers', digest + '.lib');
  if (!existsSync(file)) {
    const bytes = await pinned(`https://nodejs.org/dist/v${version}/win-${process.arch}/node.lib`, digest);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.${process.pid}.partial`, bytes);
    renameSync(`${file}.${process.pid}.partial`, file);
  }
  return file;
}

function captured(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}\n${result.stderr}`);
  return result.stdout;
}

const numeric = (left, right) => left.localeCompare(right, undefined, { numeric: true });

// What a binary asks of the system it is installed on, read back from the finished file: a builder's
// environment can raise these without failing the build.
function systemRequirementDefects(target, file) {
  const defects = [];
  if (target.os === 'darwin') {
    const minimum = /^\s*minos (\S+)$/m.exec(captured('otool', ['-l', file]))?.[1];
    if (minimum !== macosMinimum) defects.push(`${file}: needs macOS ${minimum}, not ${macosMinimum}`);
  } else if (target.os === 'linux') {
    const header = captured('objdump', ['-p', file]);
    const needed = [...header.matchAll(/^\s*NEEDED\s+(\S+)$/gm)].map(match => match[1]);
    const allowed = target.libc === 'musl' ? /^(libc\.musl-\w+\.so\.1|libc\.so|libgcc_s\.so\.1)$/ :
      /^(libc\.so\.6|libm\.so\.6|libpthread\.so\.0|libgcc_s\.so\.1|ld-linux-[\w-]+\.so\.\d)$/;
    for (const library of needed) {
      if (!allowed.test(library)) defects.push(`${file}: needs ${library}`);
    }
    const symbols = captured('objdump', ['-T', file]);
    const glibc = [...symbols.matchAll(/GLIBC_(\d[\d.]*)/g)].map(match => match[1]).sort(numeric).at(-1);
    if (glibc !== undefined && numeric(glibc, glibcMaximum) > 0) defects.push(`${file}: needs glibc ${glibc}, above ${glibcMaximum}`);
    if (/GLIBCXX_|CXXABI_/.test(symbols)) defects.push(`${file}: needs the system's libstdc++`);
  } else if (target.os === 'win32') {
    // Node.js itself and the system: a C runtime DLL would need a redistributable to be installed.
    // The import from node.exe is delayed, so that an executable of another name can stand in for it.
    const listing = captured('llvm-readobj', ['--coff-imports', file]);
    const names = kind => [...listing.matchAll(new RegExp('^' + kind + ' \\{\\r?\\n\\s*Name: (\\S+)', 'gm'))].map(match => match[1].toLowerCase());
    const immediate = names('Import');
    const delayed = names('DelayImport');
    if (!delayed.includes('node.exe')) defects.push(`${file}: does not delay its import from node.exe`);
    if (immediate.includes('node.exe')) defects.push(`${file}: imports from node.exe at load time`);
    for (const library of [...immediate, ...delayed]) {
      if (!/^(node\.exe|kernel32\.dll|ntdll\.dll)$/.test(library)) defects.push(`${file}: needs ${library}`);
    }
  }
  return defects;
}

// Pinned TypeScript 6.0.3 tarball for embedding lib.*.d.ts into pulsec-check-c when node_modules is absent.
const pinnedTypeScript = {
  version: '6.0.3',
  url: 'https://registry.npmjs.org/typescript/-/typescript-6.0.3.tgz',
  sha256: '33cd0ee1beaa8c9e9d15a9da836c62ddea4c34a42d7c2d349dbc80d94165d22a',
};

function hasLibDts(dir) {
  return existsSync(dir) && readdirSync(dir).some(name => /^lib\..+\.d\.ts$/.test(name));
}

// Returns a directory containing TypeScript's lib.*.d.ts files (with package.json alongside).
async function typescriptLibDir() {
  const local = resolve(root, 'node_modules/typescript/lib');
  if (hasLibDts(local)) return local;
  const cache = resolve(root, 'build/ts-lib-' + pinnedTypeScript.version);
  const verified = resolve(cache, pinnedTypeScript.sha256);
  const libDir = resolve(verified, 'package/lib');
  if (!hasLibDts(libDir)) {
    const archive = await pinned(pinnedTypeScript.url, pinnedTypeScript.sha256);
    const partial = `${verified}.${process.pid}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    writeFileSync(resolve(partial, 'typescript.tgz'), archive);
    try {
      run(tar, ['-xzf', 'typescript.tgz'], { cwd: partial });
      rmSync(resolve(partial, 'typescript.tgz'));
      try {
        renameSync(partial, verified);
      } catch (error) {
        if (!existsSync(verified)) throw error;
      }
    } finally {
      rmSync(partial, { recursive: true, force: true });
    }
  }
  if (!hasLibDts(libDir)) throw new Error(`No lib.*.d.ts found in ${libDir}`);
  return libDir;
}

// The oldest systems that a supported Node.js release runs on.
const macosMinimum = '11.0';
const glibcMaximum = '2.28';

const target = hostTarget();
const output = resolve(root, values.out ?? 'build/prebuilt', target.name);
const staging = output + '.staging';
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
const binaries = resolve(staging, manifest.version);
try {
  // A package without the V8 addons is incomplete, so their compilation must not fail quietly.
  const environment = { ...process.env, PULSEC_REQUIRE_V8_ADDONS: '1' };
  if (process.platform === 'linux') environment.PULSEC_CXX_LDFLAGS ??= '-static-libstdc++ -static-libgcc';
  if (process.platform === 'darwin') environment.MACOSX_DEPLOYMENT_TARGET = macosMinimum;
  for (const [index, abi] of nodeAbis.entries()) {
    const built = resolve(staging, '.abi' + abi.modules);
    const buildArgs = [resolve(root, 'scripts/build-compiler.mts'), '--out', built, ...(index > 0 ? ['--abi-only'] : [])];
    run(process.execPath, buildArgs, {
      cwd: root, env: { ...environment, PULSEC_NODE_INCLUDE: await nodeHeaders(abi),
        ...(process.platform === 'win32' ? { PULSEC_NODE_LIB: await nodeLibrary(abi) } : {}) },
    });
    // The build leaves the V8 addon out when its compilation fails. A package without it is incomplete.
    const expected = index === 0 ? addons : abiDependentAddons;
    for (const name of expected) {
      if (!existsSync(resolve(built, name))) throw new Error(`${name} was not built for ABI ${abi.modules}`);
    }
    mkdirSync(resolve(binaries, 'abi' + abi.modules), { recursive: true });
    if (index === 0) {
      for (const name of abiIndependentAddons) renameSync(resolve(built, name), resolve(binaries, name));
    }
    for (const name of abiDependentAddons) renameSync(resolve(built, name), resolve(binaries, 'abi' + abi.modules, name));
    rmSync(built, { recursive: true, force: true });
  }
  if (prebuiltExecutables(target).includes(checkBinary)) {
    const tsLib = await typescriptLibDir();
    const checkOut = resolve(binaries, checkBinary);
    run(process.execPath, [resolve(root, 'packages/check/c-native/build.mts')], {
      cwd: root,
      env: { ...environment, PULSEC_C_OUT: checkOut, PULSEC_TS_LIB: tsLib },
    });
    if (!existsSync(checkOut)) throw new Error(`${checkBinary} was not built`);
  }
  writeFileSync(resolve(staging, 'package.json'), JSON.stringify(packageManifest(target, manifest), null, 2) + '\n');
  writeFileSync(resolve(staging, 'README.md'), `# ${packageName(target)}

Prebuilt native addons of [pulsec](https://www.npmjs.com/package/pulsec) for \`${target.name}\`.
Install \`pulsec\`; it selects this package on a matching system.
`);
  copyFileSync(resolve(root, 'LICENSE'), resolve(staging, 'LICENSE'));
  const defects = [];
  for (const file of targetPackageFiles(target, manifest.version)) {
    if (!existsSync(resolve(staging, file))) defects.push(`${file} is missing from the package`);
    else defects.push(...systemRequirementDefects(target, resolve(staging, file)));
  }
  if (defects.length) throw new Error(defects.join('\n'));
  // Loading is the one check that needs no other Node.js release: every addon this process can run must open.
  const loadable = nodeAbis.some(abi => abi.modules === process.versions.modules) ?
    packageFiles(manifest.version, [{ modules: process.versions.modules }]) :
    abiIndependentAddons.map(name => manifest.version + '/' + name);
  const opened = spawnSync(process.execPath, ['-e', `
    for (const file of ${JSON.stringify(loadable)}) {
      const addon = { exports: {} };
      process.dlopen(addon, ${JSON.stringify(staging)} + '/' + file);
      if (Object.keys(addon.exports).length === 0) throw new Error(file + ' exports nothing');
    }
  `], { encoding: 'utf8' });
  if (opened.status !== 0) throw new Error(opened.stderr || opened.error?.message);
  if (prebuiltExecutables(target).includes(checkBinary)) {
    const checkOut = resolve(binaries, checkBinary);
    const probe = spawnSync(checkOut, [], { encoding: 'utf8' });
    if (probe.error) throw probe.error;
    if (probe.status !== 2 || !probe.stderr.includes(checkBinary)) {
      throw new Error(`${checkBinary} smoke check failed (status ${probe.status}): ${probe.stderr}`);
    }
  }
  rmSync(output, { recursive: true, force: true });
  mkdirSync(dirname(output), { recursive: true });
  renameSync(staging, output);
  console.log(output);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
