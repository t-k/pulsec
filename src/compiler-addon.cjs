'use strict';

// Finds and loads the native addons. A build from source in this package comes first, so that what
// the install chose to build is what runs. Then the prebuilt platform package beside this package,
// then one the package manager put elsewhere. The entry tries the first two itself and loads this
// file for the rest, which is why nothing here runs before a candidate has failed.

// The release these files belong to. A platform package keeps its binaries under this name, so one
// of another release, which a package manager can leave beside this package, holds no candidate.
const version = '0.4.1';

// The addons that call V8 directly are tied to one Node.js ABI. The Node-API ones are not.
function addonFile(name, modules) {
  const abiIndependent = name === 'compiler.node' || name === 'compiler-napi.node';
  return version + '/' + (abiIndependent ? name : 'abi' + modules + '/' + name);
}

// The platform package that holds the binaries for a process.
function prebuiltPackage(platform, arch, musl) {
  const base = '@pulsec/' + platform + '-' + arch;
  if (platform === 'linux') return base + (musl ? '-musl' : '-gnu');
  if (platform === 'win32') return base + '-msvc';
  return base;
}

// musl's ldd names it. A system without that file is asked through the process report, which is slow.
function runsOnMusl() {
  try {
    return require('node:fs').readFileSync('/usr/bin/ldd', 'utf8').includes('musl');
  } catch {
    return process.report.getReport().header.glibcVersionRuntime === undefined;
  }
}

function createOpener({ platform, arch, modules, directory, dlopen, resolve, exists, musl }) {
  let packageName;

  function load(path, failures) {
    try {
      const addon = { exports: {} };
      dlopen(addon, path);
      return addon.exports;
    } catch (error) {
      failures.push({ path, error });
      return undefined;
    }
  }

  function beside(file, failures) {
    packageName ??= prebuiltPackage(platform, arch, platform === 'linux' && musl());
    return load(directory + '/../../' + packageName + '/' + file, failures);
  }

  // A package manager that hoists puts the platform package away from this one. Its resolver finds it.
  function hoisted(file, failures) {
    let manifest;
    try {
      manifest = resolve(packageName + '/package.json');
    } catch {
      return undefined;
    }
    return load(manifest.slice(0, -'package.json'.length) + file, failures);
  }

  // Returns undefined when the platform package holds no loadable binary of this release and ABI.
  function openPrebuilt(name) {
    const file = addonFile(name, modules);
    const failures = [];
    return beside(file, failures) ?? hoisted(file, failures);
  }

  function tryOpen(name) {
    const file = addonFile(name, modules);
    const failures = [];
    const local = directory + '/../build/' + name;
    const found = load(local, failures) ?? beside(file, failures) ?? hoisted(file, failures);
    return { found, failures, local };
  }

  function openAddon(name) {
    const { found, failures, local } = tryOpen(name);
    if (found !== undefined) return found;
    // A binary that is there and does not load is a defect to report, not an addon that was never
    // installed. Its failure carries the path, and whether it came from a platform package: a local
    // build can be left over from another Node.js, a packaged binary for this release and ABI cannot.
    for (const { path, error } of failures) {
      if (exists(path)) throw Object.assign(error, { addonPath: path, addonPackaged: path !== local });
    }
    throw failures[0].error;
  }

  // Opens the full module addon: prefers the V8-validated build for this ABI, and falls back to
  // the ABI-independent Node-API build when no packaged V8 addon exists for this ABI (or a local
  // build was left over from another Node.js). A packaged V8 addon that exists and fails to load
  // is a defect and is reported directly, even if a stale local build also failed earlier.
  function openModuleAddon() {
    const { found, failures, local } = tryOpen('compiler-module.node');
    if (found !== undefined) return found;
    for (const { path, error } of failures) {
      if (path !== local && exists(path)) {
        throw Object.assign(error, { addonPath: path, addonPackaged: true });
      }
    }
    return openAddon('compiler-napi.node');
  }

  return { openAddon, openModuleAddon, openPrebuilt };
}

const host = createOpener({
  platform: process.platform,
  arch: process.arch,
  modules: process.versions.modules,
  directory: __dirname,
  // Looked up on each call so that a later replacement of process.dlopen is honoured.
  dlopen: (addon, path) => process.dlopen(addon, path),
  resolve: require.resolve,
  exists: path => require('node:fs').existsSync(path),
  musl: runsOnMusl,
});

exports.version = version;
exports.addonFile = addonFile;
exports.prebuiltPackage = prebuiltPackage;
exports.createOpener = createOpener;
exports.openAddon = host.openAddon;
exports.openModuleAddon = host.openModuleAddon;
exports.openPrebuilt = host.openPrebuilt;
