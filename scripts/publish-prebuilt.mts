// Publishes a release: every platform package, then the main package with those as exact optional
// dependencies. Each tarball is made once, by the job that built and checked it (--pack-only), and
// that file is what is verified here, compared against the registry, and published. A version the
// registry already has must be that same tarball, so the job can be rerun after a failure and cannot
// mix two builds. The order and the rerun are modelled in verification/tla/PublishPrebuilt.tla.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { optionalDependencies, packageManifest, packageName, publishPlan, targetPackageFiles, targets } from './prebuilt-targets.mts';

// Windows ships a tar that also reads zip archives. A shell's own tar may come first on the path.
const tar = process.platform === 'win32' ? resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe') : 'tar';

// Assembles the directory to publish for one target. The manifest is written from the release, not
// taken from the build, and only the release's binaries are copied, each a non-empty regular file.
export function stagePlatformPackage(target, root, built, staged, repository) {
  rmSync(staged, { recursive: true, force: true });
  for (const file of targetPackageFiles(target, root.version)) {
    const source = resolve(built, file);
    const status = lstatSync(source, { throwIfNoEntry: false });
    if (status === undefined) throw new Error(`${target.name}: ${file} is missing`);
    if (!status.isFile() || status.size === 0) throw new Error(`${target.name}: ${file} is not a binary`);
    mkdirSync(dirname(resolve(staged, file)), { recursive: true });
    copyFileSync(source, resolve(staged, file));
  }
  writeFileSync(resolve(staged, 'package.json'), JSON.stringify(packageManifest(target, root), null, 2) + '\n');
  writeFileSync(resolve(staged, 'README.md'), `# ${packageName(target)}

Prebuilt native addons of [pulsec](https://www.npmjs.com/package/pulsec) for \`${target.name}\`.
Install \`pulsec\`; it selects this package on a matching system.
`);
  copyFileSync(resolve(repository, 'LICENSE'), resolve(staged, 'LICENSE'));
}

// The main package's manifest as published: the development one plus the platform packages.
export function publishedManifest(root) {
  return { ...root, optionalDependencies: { ...root.optionalDependencies, ...optionalDependencies(root.version) } };
}

// The integrity npm records for a tarball.
export function tarballIntegrity(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

// Returns why the registry cannot be continued from, one line per package: a version that is there
// with other contents is another build, and publishing around it would mix the two. `local` and
// `registry` map a package name to an integrity; a package the registry lacks is absent from the latter.
export function registryDefects(local, registry) {
  const defects = [];
  for (const [name, integrity] of local) {
    const existing = registry.get(name);
    if (existing !== undefined && existing !== integrity) {
      defects.push(`${name}: the registry has ${existing}, this build is ${integrity}`);
    }
  }
  return defects;
}

// Returns what keeps an unpacked tarball from being the package this release publishes, one line per
// defect: its manifest must be the expected one, and its files exactly the expected ones, each a
// non-empty regular file. `contents` maps a file to the bytes it must have, for the files that are known.
export function unpackedDefects(label, directory, manifest, files, contents = new Map()) {
  const defects = [];
  const found = [];
  const walk = prefix => {
    for (const entry of readdirSync(resolve(directory, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) walk(path + '/');
      else {
        found.push(path);
        if (!entry.isFile()) defects.push(`${label}: ${path} is not a regular file`);
        else if (lstatSync(resolve(directory, path)).size === 0) defects.push(`${label}: ${path} is empty`);
        else if (contents.has(path) && !contents.get(path).equals(readFileSync(resolve(directory, path)))) {
          defects.push(`${label}: ${path} differs from this release`);
        }
      }
    }
  };
  walk('');
  const expected = new Set([...files, 'package.json']);
  for (const path of found) if (!expected.has(path)) defects.push(`${label}: ${path} is not part of the package`);
  for (const path of expected) if (!found.includes(path)) defects.push(`${label}: ${path} is missing`);
  if (found.includes('package.json')) {
    let actual;
    try {
      actual = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
    } catch {
      actual = undefined;
    }
    if (JSON.stringify(actual) !== JSON.stringify(manifest)) defects.push(`${label}: the manifest is not the one of this release`);
  }
  return defects;
}

// Reads `npm view <name>@<version> version dist.integrity --json`. Returns undefined for a version the
// registry does not have, and its integrity for one it has. Anything else leaves the answer unknown,
// and a release must not start on an unknown registry.
export function registryIntegrity(specifier, status, stdout) {
  const text = stdout.trim();
  let answer;
  try {
    answer = text === '' ? undefined : JSON.parse(text);
  } catch {
    throw new Error(`npm view ${specifier} did not answer in JSON`);
  }
  if (status !== 0) {
    if (answer?.error?.code === 'E404') return undefined;
    throw new Error(`npm view ${specifier} failed: ${answer?.error?.code ?? 'no error code'}`);
  }
  // npm prints nothing for a version that an existing package does not have.
  if (answer === undefined) return undefined;
  const integrity = answer['dist.integrity'];
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error(`npm view ${specifier} gave no usable integrity`);
  }
  return integrity;
}

// The artifact whose copy of the main package is the one published. Every build job packs the main
// package to check its own platform package against it.
export const mainTarballTarget = 'linux-x64-gnu';

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    // Stage and pack the main package and one target's from --packages into build/publish, print the
    // two tarballs, and ask the registry nothing.
    'pack-only': { type: 'boolean' },
    target: { type: 'string' },
    // The directory that holds one built package directory per target (scripts/build-prebuilt.mts).
    packages: { type: 'string' },
    // The directory that holds one prebuilt-<target> directory of tarballs per target.
    tarballs: { type: 'string' },
    'dry-run': { type: 'boolean' },
  } });
  const repository = fileURLToPath(new URL('..', import.meta.url));
  const root = JSON.parse(readFileSync(resolve(repository, 'package.json'), 'utf8'));
  const staging = resolve(repository, 'build/publish');
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  // npm is a command script on Windows, which only a shell starts, and a shell reads the paths among
  // the arguments again. Its JavaScript entry is started directly there instead.
  const [npm, entry] = process.platform === 'win32' ?
    [process.execPath, [process.env.npm_execpath ?? resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')]] : ['npm', []];
  const run = (args, cwd) => {
    const result = spawnSync(npm, [...entry, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed in ${cwd}`);
    return result.stdout;
  };
  const unpack = (tarball, directory) => {
    mkdirSync(directory, { recursive: true });
    // Relative names: a tar that reads C: as a remote host is on some Windows paths.
    const unpacked = spawnSync(tar, ['-xzf', relative(directory, tarball), '--strip-components', '1'], { cwd: directory, stdio: 'inherit' });
    if (unpacked.status !== 0) throw new Error(`${tarball} did not unpack`);
  };
  const tarballName = name => name.replace('@', '').replace('/', '-') + '-' + root.version + '.tgz';
  // Ensure dist/ is built from src/ and bin/ before packing or checking mainFiles().
  // Force bootstrap mode so --pack-only and verify produce byte-identical dist/ regardless
  // of whether native addons are present in build/.
  const ensureDist = () => {
    const built = spawnSync(process.execPath, [resolve(repository, 'scripts/build-ts.mts'), '--clean'], {
      cwd: repository,
      env: { ...process.env, PULSEC_TS_BOOTSTRAP: '1' },
      stdio: 'inherit',
    });
    if (built.status !== 0) throw new Error('scripts/build-ts.mts failed');
  };
  // The files of the main package as this checkout packs them. Scripts stay off throughout.
  const mainFiles = () => JSON.parse(run(['pack', '--json', '--dry-run', '--ignore-scripts'], repository))[0]
    .files.map(file => file.path).filter(path => path !== 'package.json');

  if (values['pack-only']) {
    ensureDist();
    const target = targets.find(target => target.name === values.target);
    if (!target) throw new Error(`--pack-only needs --target, one of ${targets.map(target => target.name).join(', ')}`);
    const pack = directory => resolve(staging,
      JSON.parse(run(['pack', '--json', '--ignore-scripts', '--pack-destination', staging], directory))[0].filename);
    const staged = resolve(staging, target.name);
    stagePlatformPackage(target, root, resolve(repository, values.packages ?? 'build/prebuilt', target.name), staged, repository);
    console.log(pack(staged));
    // The main package is packed as it is, unpacked, and given the platform packages there, so that
    // the tracked manifest stays as development needs it.
    const plain = pack(repository);
    const main = resolve(staging, 'main');
    unpack(plain, main);
    rmSync(plain);
    writeFileSync(resolve(main, 'package.json'), JSON.stringify(publishedManifest(root), null, 2) + '\n');
    console.log(pack(main));
    process.exit(0);
  }

  const artifacts = resolve(repository, values.tarballs ?? 'build/artifacts');
  const tarballs = new Map(targets.map(target =>
    [packageName(target), resolve(artifacts, 'prebuilt-' + target.name, tarballName(packageName(target)))]));
  tarballs.set(root.name, resolve(artifacts, 'prebuilt-' + mainTarballTarget, tarballName(root.name)));

  // Nothing is published before every tarball is known to hold this release and nothing else.
  const defects = [];
  for (const target of targets) {
    const tarball = tarballs.get(packageName(target));
    if (!lstatSync(tarball, { throwIfNoEntry: false })?.isFile()) {
      defects.push(`${target.name}: ${tarball} is missing`);
      continue;
    }
    const unpacked = resolve(staging, 'verify', target.name);
    unpack(tarball, unpacked);
    defects.push(...unpackedDefects(target.name, unpacked, packageManifest(target, root),
      [...targetPackageFiles(target, root.version), 'README.md', 'LICENSE']));
  }
  const mainTarball = tarballs.get(root.name);
  if (!lstatSync(mainTarball, { throwIfNoEntry: false })?.isFile()) defects.push(`${root.name}: ${mainTarball} is missing`);
  else {
    ensureDist();
    const unpacked = resolve(staging, 'verify', 'main');
    unpack(mainTarball, unpacked);
    const files = mainFiles();
    defects.push(...unpackedDefects(root.name, unpacked, publishedManifest(root), files,
      new Map(files.map(path => [path, readFileSync(resolve(repository, path))]))));
  }
  if (defects.length) throw new Error('The tarballs are not this release:\n' + defects.join('\n'));

  const local = new Map([...tarballs].map(([name, tarball]) => [name, tarballIntegrity(readFileSync(tarball))]));
  const registry = new Map();
  for (const name of local.keys()) {
    const specifier = name + '@' + root.version;
    const viewed = spawnSync(npm, [...entry, 'view', specifier, 'version', 'dist.integrity', '--json'], { encoding: 'utf8' });
    const integrity = registryIntegrity(specifier, viewed.status, viewed.stdout);
    if (integrity !== undefined) registry.set(name, integrity);
  }
  const mismatches = registryDefects(local, registry);
  if (mismatches.length) {
    throw new Error('This release is already on the registry with other contents. Publish a new version.\n' + mismatches.join('\n'));
  }
  const published = new Set([...registry.keys()].map(name => name + '@' + root.version));
  for (const name of publishPlan(root.version, published, root.name)) {
    console.log(`${values['dry-run'] ? 'would publish' : 'publishing'} ${name}@${root.version} ${local.get(name)}`);
    if (!values['dry-run']) run(['publish', tarballs.get(name), '--access', 'public', '--provenance'], staging);
  }
}
