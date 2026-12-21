// The prebuilt platform packages and the Node.js ABIs each one carries. The loader
// (src/compiler-addon.cjs) derives the same package names from process.platform and process.arch.

// One entry per supported Node.js release line. The addons that call V8 are compiled against the
// oldest supported release of each line, whose headers are pinned by digest, as are the import
// libraries (win-<arch>/node.lib) that the Windows addons link against.
export const nodeAbis = [
  { modules: '127', version: '22.18.0',
    headers: 'c99fd7e0a7d2b7563ef5276e09a1f23559381c601ef80ccdce91259d6f6d0971',
    libraries: { x64: '4af0951712fb05a686a03e0592880e195ba53e5eb70e224d7ea7b8b76f2a3e86',
      arm64: 'c174ae3348a4a59c9d61629a7a73a38679fd27c55b2a7d85a2ea3e65de2beb13' } },
  { modules: '137', version: '24.11.0',
    headers: '2ff9a57553fabfa0498ed7ecb853760006c795d544179c00bce329bb736d4530',
    libraries: { x64: '05f6163d27cfc385e7d39fdf2e4d0950e6e56b5f85da5df9f201ecd7e3d2b69a',
      arm64: 'fb036d418573ea032176a432dd14bc7d929c2a7d9f7a2d0d5239c2d9448a608e' } },
  { modules: '147', version: '26.0.0',
    headers: 'cefe207f1f02075ed0e72dac1799188841b5d1e50eea83074feaea3d26960b11',
    libraries: { x64: 'f870fc3af0b3d8c6e79b5d10f5872e472beefc6e4051b97eb825a801bc00eb52',
      arm64: '77b20d81472caffdcf60bbd76d623961c81208af359b97f19e215f8c85943942' } },
];

// `libc` is the value npm, pnpm and yarn match against the installing system.
export const targets = [
  { name: 'darwin-arm64', os: 'darwin', cpu: 'arm64' },
  { name: 'darwin-x64', os: 'darwin', cpu: 'x64' },
  { name: 'linux-arm64-gnu', os: 'linux', cpu: 'arm64', libc: 'glibc' },
  { name: 'linux-x64-gnu', os: 'linux', cpu: 'x64', libc: 'glibc' },
  { name: 'linux-arm64-musl', os: 'linux', cpu: 'arm64', libc: 'musl' },
  { name: 'linux-x64-musl', os: 'linux', cpu: 'x64', libc: 'musl' },
  { name: 'win32-arm64-msvc', os: 'win32', cpu: 'arm64' },
  { name: 'win32-x64-msvc', os: 'win32', cpu: 'x64' },
];

export const abiIndependentAddons = ['compiler.node', 'compiler-napi.node'];
export const abiDependentAddons = ['compiler-module.node', 'compiler-js.node'];
export const addons = [...abiIndependentAddons, ...abiDependentAddons];
export const checkBinary = 'pulsec-check-c';

// Standalone native executables carried by POSIX platform packages (pulsec-check-c is POSIX C11).
export function prebuiltExecutables(target) {
  return target?.os === 'win32' ? [] : [checkBinary];
}

export function packageName(target) {
  return '@pulsec/' + target.name;
}

// The Node.js addons a complete platform package holds, relative to its root. They sit under the
// release so that the loader of another release finds nothing here (src/compiler-addon.cjs).
export function packageFiles(version, abis = nodeAbis) {
  const files = abiIndependentAddons.map(name => version + '/' + name);
  for (const { modules } of abis) {
    for (const name of abiDependentAddons) files.push(version + '/abi' + modules + '/' + name);
  }
  return files;
}

// All files a platform package holds under the release directory, including POSIX executables.
export function targetPackageFiles(target, version, abis = nodeAbis) {
  return [
    ...packageFiles(version, abis),
    ...prebuiltExecutables(target).map(name => version + '/' + name),
  ];
}

export function packageManifest(target, root) {
  return {
    name: packageName(target),
    version: root.version,
    description: 'Prebuilt native addons of pulsec for ' + target.name + '.',
    license: root.license,
    author: root.author,
    homepage: root.homepage,
    repository: root.repository,
    bugs: root.bugs,
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? { libc: [target.libc] } : {}),
    engines: root.engines,
    files: targetPackageFiles(target, root.version),
  };
}

// The platform packages as exact optional dependencies of the main package.
export function optionalDependencies(version) {
  return Object.fromEntries(targets.map(target => [packageName(target), version]));
}

// The POSIX platform packages carrying pulsec-check-c as exact optional dependencies of @pulsec/check.
export function checkOptionalDependencies(version) {
  return Object.fromEntries(
    targets
      .filter(target => prebuiltExecutables(target).includes(checkBinary))
      .map(target => [packageName(target), version]),
  );
}

// What is still to publish, the main package last: a main package must never be on the registry
// before every platform package of its version is. `published` holds `name@version` specifiers.
export function publishPlan(version, published, main = 'pulsec') {
  const plan = targets.map(packageName).filter(name => !published.has(name + '@' + version));
  if (!published.has(main + '@' + version)) plan.push(main);
  return plan;
}
