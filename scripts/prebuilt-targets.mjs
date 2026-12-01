// The prebuilt platform packages and the Node.js ABIs each one carries. The loader
// (src/compiler-addon.cjs) derives the same package names from process.platform and process.arch.

// One entry per supported Node.js release line. The addons that call V8 are compiled against the
// oldest supported release of each line, whose headers are pinned by digest.
export const nodeAbis = [
  { modules: '127', version: '22.18.0',
    headers: 'c99fd7e0a7d2b7563ef5276e09a1f23559381c601ef80ccdce91259d6f6d0971' },
  { modules: '137', version: '24.11.0',
    headers: '2ff9a57553fabfa0498ed7ecb853760006c795d544179c00bce329bb736d4530' },
  { modules: '147', version: '26.0.0',
    headers: 'cefe207f1f02075ed0e72dac1799188841b5d1e50eea83074feaea3d26960b11' },
];

// `libc` is the value npm, pnpm and yarn match against the installing system.
export const targets = [
  { name: 'darwin-arm64', os: 'darwin', cpu: 'arm64' },
  { name: 'darwin-x64', os: 'darwin', cpu: 'x64' },
  { name: 'linux-arm64-gnu', os: 'linux', cpu: 'arm64', libc: 'glibc' },
  { name: 'linux-x64-gnu', os: 'linux', cpu: 'x64', libc: 'glibc' },
  { name: 'linux-arm64-musl', os: 'linux', cpu: 'arm64', libc: 'musl' },
  { name: 'linux-x64-musl', os: 'linux', cpu: 'x64', libc: 'musl' },
];

export const addons = ['compiler.node', 'compiler-module.node', 'compiler-js.node'];

export function packageName(target) {
  return '@pulsec/' + target.name;
}

// The binaries a complete platform package holds, relative to its root. They sit under the release
// so that the loader of another release finds nothing here (src/compiler-addon.cjs).
export function packageFiles(version, abis = nodeAbis) {
  const files = [version + '/compiler.node'];
  for (const { modules } of abis) {
    files.push(version + '/abi' + modules + '/compiler-module.node', version + '/abi' + modules + '/compiler-js.node');
  }
  return files;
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
    files: packageFiles(root.version),
  };
}

// The platform packages as exact optional dependencies of the main package.
export function optionalDependencies(version) {
  return Object.fromEntries(targets.map(target => [packageName(target), version]));
}

// What is still to publish, the main package last: a main package must never be on the registry
// before every platform package of its version is. `published` holds `name@version` specifiers.
export function publishPlan(version, published, main = 'pulsec') {
  const plan = targets.map(packageName).filter(name => !published.has(name + '@' + version));
  if (!published.has(main + '@' + version)) plan.push(main);
  return plan;
}
