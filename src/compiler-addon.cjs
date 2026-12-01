'use strict';

// Finds and loads the native addons: a prebuilt platform package beside this package first, then a
// build from source in this package, then a platform package that the package manager put elsewhere.
// The entry tries the first two itself and loads this file for the rest. This file stays free of
// node:fs and node:path: a candidate that does not exist is found by its failed dlopen.

// The addons that call V8 directly are tied to one Node.js ABI. The Node-API one is not.
function addonFile(name, modules) {
  return name === 'compiler.node' ? name : 'abi' + modules + '/' + name;
}

// The platform packages that can hold a binary for this process, the likelier one first.
function prebuiltPackages(platform, arch) {
  const base = '@pulsec/' + platform + '-' + arch;
  if (platform === 'linux') return [base + '-gnu', base + '-musl'];
  if (platform === 'win32') return [base + '-msvc'];
  return [base];
}

function createOpener({ platform, arch, modules, directory, dlopen, resolve }) {
  const packages = prebuiltPackages(platform, arch);

  function load(path) {
    const addon = { exports: {} };
    dlopen(addon, path);
    return addon.exports;
  }

  function beside(file) {
    for (const name of packages) {
      try {
        return load(directory + '/../../' + name + '/' + file);
      } catch {
        // Absent, or built for another libc or ABI.
      }
    }
    return undefined;
  }

  // A package manager that hoists puts the platform package away from this one. Its resolver finds it.
  function hoisted(file) {
    for (const name of packages) {
      let manifest;
      try {
        manifest = resolve(name + '/package.json');
      } catch {
        continue;
      }
      try {
        return load(manifest.slice(0, -'package.json'.length) + file);
      } catch {
        // The other package may still hold a binary for this libc.
      }
    }
    return undefined;
  }

  // Returns undefined when no platform package holds a loadable binary.
  function openPrebuilt(name) {
    const file = addonFile(name, modules);
    return beside(file) ?? hoisted(file);
  }

  function openAddon(name) {
    const file = addonFile(name, modules);
    const near = beside(file);
    if (near !== undefined) return near;
    let failure;
    try {
      return load(directory + '/../build/' + name);
    } catch (error) {
      failure = error;
    }
    const far = hoisted(file);
    if (far !== undefined) return far;
    // Callers tell a missing addon from a broken one by the code of the local build's failure.
    throw failure;
  }

  return { openAddon, openPrebuilt };
}

const host = createOpener({
  platform: process.platform,
  arch: process.arch,
  modules: process.versions.modules,
  directory: __dirname,
  // Looked up on each call so that a later replacement of process.dlopen is honoured.
  dlopen: (addon, path) => process.dlopen(addon, path),
  resolve: require.resolve,
});

exports.addonFile = addonFile;
exports.prebuiltPackages = prebuiltPackages;
exports.createOpener = createOpener;
exports.openAddon = host.openAddon;
exports.openPrebuilt = host.openPrebuilt;
