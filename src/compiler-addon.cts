'use strict';

export type AddonError = Error & {
  code?: string;
  addonPath?: string;
  addonPackaged?: boolean;
};

export interface AddonFailure {
  path: string;
  error: AddonError;
}

export interface OpenerConfig {
  platform: string;
  arch: string;
  modules: string;
  directory: string;
  dlopen: (addon: { exports: Record<string, unknown> }, path: string) => void;
  resolve: (id: string) => string;
  exists: (path: string) => boolean;
  musl: () => boolean;
}

export interface AddonOpener {
  openAddon: (name: string) => Record<string, unknown>;
  openModuleAddon: () => Record<string, unknown>;
  openPrebuilt: (name: string) => Record<string, unknown> | undefined;
}

// Finds and loads the native addons. A build from source in this package comes first, so that what
// the install chose to build is what runs. Then the prebuilt platform package beside this package,
// then one the package manager put elsewhere. The entry tries the first two itself and loads this
// file for the rest, which is why nothing here runs before a candidate has failed.

// The release these files belong to. A platform package keeps its binaries under this name, so one
// of another release, which a package manager can leave beside this package, holds no candidate.
const version = '0.10.10';

// The addons that call V8 directly are tied to one Node.js ABI. The Node-API ones are not.
function addonFile(name: string, modules: string): string {
  const abiIndependent = name === 'compiler.node' || name === 'compiler-napi.node';
  return version + '/' + (abiIndependent ? name : 'abi' + modules + '/' + name);
}

// The platform package that holds the binaries for a process.
function prebuiltPackage(platform: string, arch: string, musl: boolean): string {
  const base = '@pulsec/' + platform + '-' + arch;
  if (platform === 'linux') return base + (musl ? '-musl' : '-gnu');
  if (platform === 'win32') return base + '-msvc';
  return base;
}

// musl's ldd names it. A system without that file is asked through the process report, which is slow.
function runsOnMusl(): boolean {
  try {
    return (require('node:fs') as typeof import('node:fs')).readFileSync('/usr/bin/ldd', 'utf8').includes('musl');
  } catch {
    const report = process.report.getReport() as { header?: { glibcVersionRuntime?: unknown } };
    return report.header?.glibcVersionRuntime === undefined;
  }
}

function createOpener({ platform, arch, modules, directory, dlopen, resolve, exists, musl }: OpenerConfig): AddonOpener {
  let packageName: string | undefined;

  function load(path: string, failures: AddonFailure[]): Record<string, unknown> | undefined {
    try {
      const addon = { exports: {} as Record<string, unknown> };
      dlopen(addon, path);
      return addon.exports;
    } catch (error) {
      failures.push({ path, error: error as AddonError });
      return undefined;
    }
  }

  function beside(file: string, failures: AddonFailure[]): Record<string, unknown> | undefined {
    packageName ??= prebuiltPackage(platform, arch, platform === 'linux' && musl());
    return load(directory + '/../../' + packageName + '/' + file, failures);
  }

  // A package manager that hoists puts the platform package away from this one. Its resolver finds it.
  function hoisted(file: string, failures: AddonFailure[]): Record<string, unknown> | undefined {
    let manifest: string;
    try {
      manifest = resolve(packageName + '/package.json');
    } catch {
      return undefined;
    }
    return load(manifest.slice(0, -'package.json'.length) + file, failures);
  }

  // Returns undefined when the platform package holds no loadable binary of this release and ABI.
  function openPrebuilt(name: string): Record<string, unknown> | undefined {
    const file = addonFile(name, modules);
    const failures: AddonFailure[] = [];
    return beside(file, failures) ?? hoisted(file, failures);
  }

  function tryOpen(name: string): { found: Record<string, unknown> | undefined; failures: AddonFailure[]; local: string } {
    const file = addonFile(name, modules);
    const failures: AddonFailure[] = [];
    const local = directory + '/../build/' + name;
    const found = load(local, failures) ?? beside(file, failures) ?? hoisted(file, failures);
    return { found, failures, local };
  }

  function openAddon(name: string): Record<string, unknown> {
    const { found, failures, local } = tryOpen(name);
    if (found !== undefined) return found;
    // A binary that is there and does not load is a defect to report, not an addon that was never
    // installed. Prefer reporting a packaged binary's failure over a stale local build's failure
    // so a broken package binary is never hidden by a leftover local build from another Node.js.
    for (const { path, error } of failures) {
      if (path !== local && exists(path)) throw Object.assign(error, { addonPath: path, addonPackaged: true });
    }
    for (const { path, error } of failures) {
      if (exists(path)) throw Object.assign(error, { addonPath: path, addonPackaged: false });
    }
    throw failures[0].error;
  }

  // Opens the full module addon: prefers the V8-validated build for this ABI, and falls back to
  // the ABI-independent Node-API build when no packaged V8 addon exists for this ABI (or a local
  // build was left over from another Node.js). A packaged V8 addon that exists and fails to load
  // is a defect and is reported directly.
  function openModuleAddon(): Record<string, unknown> {
    try {
      return openAddon('compiler-module.node');
    } catch (error) {
      const err = error as AddonError;
      if (err.code !== 'ERR_DLOPEN_FAILED' || err.addonPackaged) throw err;
      return openAddon('compiler-napi.node');
    }
  }

  return { openAddon, openModuleAddon, openPrebuilt };
}

const host = createOpener({
  platform: process.platform,
  arch: process.arch,
  modules: process.versions.modules,
  directory: __dirname,
  // Looked up on each call so that a later replacement of process.dlopen is honoured.
  dlopen: (addon, path) => (process.dlopen as (mod: object, filename: string) => void)(addon, path),
  resolve: require.resolve,
  exists: path => (require('node:fs') as typeof import('node:fs')).existsSync(path),
  musl: runsOnMusl,
});

exports.version = version;
exports.addonFile = addonFile;
exports.prebuiltPackage = prebuiltPackage;
exports.createOpener = createOpener;
exports.openAddon = host.openAddon;
exports.openModuleAddon = host.openModuleAddon;
exports.openPrebuilt = host.openPrebuilt;
