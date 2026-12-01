// Publishes a release: every platform package, then the main package with those as exact optional
// dependencies. Each package is assembled here from the files this release is allowed to hold, packed
// once, and that tarball is what the registry is compared against and what is published. A version
// the registry already has must be that same tarball, so the job can be rerun after a failure and
// cannot mix two builds. The order and the rerun are modelled in verification/tla/PublishPrebuilt.tla.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { optionalDependencies, packageFiles, packageManifest, packageName, publishPlan, targets } from './prebuilt-targets.mjs';

// Assembles the directory to publish for one target. The manifest is written from the release, not
// taken from the build, and only the release's binaries are copied, each a non-empty regular file.
export function stagePlatformPackage(target, root, built, staged, repository) {
  rmSync(staged, { recursive: true, force: true });
  for (const file of packageFiles(root.version)) {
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    // The directory that holds one built package directory per target.
    packages: { type: 'string' },
    'dry-run': { type: 'boolean' },
    // Stage and pack the main package and one target's, print the two tarballs, and ask the registry nothing.
    'pack-only': { type: 'boolean' },
    target: { type: 'string' },
  } });
  const repository = fileURLToPath(new URL('..', import.meta.url));
  const root = JSON.parse(readFileSync(resolve(repository, 'package.json'), 'utf8'));
  const packages = resolve(repository, values.packages ?? 'build/prebuilt');
  const staging = resolve(repository, 'build/publish');
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const run = (args, cwd) => {
    const result = spawnSync(npm, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed in ${cwd}`);
    return result.stdout;
  };
  // Scripts stay off: nothing in a staged directory is meant to run.
  const pack = directory => resolve(staging,
    JSON.parse(run(['pack', '--json', '--ignore-scripts', '--pack-destination', staging], directory))[0].filename);

  const packed = values['pack-only'] ? targets.filter(target => target.name === values.target) : targets;
  if (packed.length === 0) throw new Error(`--pack-only needs --target, one of ${targets.map(target => target.name).join(', ')}`);
  const tarballs = new Map();
  for (const target of packed) {
    const staged = resolve(staging, target.name);
    stagePlatformPackage(target, root, resolve(packages, target.name), staged, repository);
    tarballs.set(packageName(target), pack(staged));
  }
  // The main package is packed as it is, unpacked, and given the platform packages there, so that
  // the tracked manifest stays as development needs it.
  const plain = pack(repository);
  const main = resolve(staging, 'main');
  mkdirSync(main);
  const unpacked = spawnSync('tar', ['-xzf', plain, '-C', main, '--strip-components', '1'], { stdio: 'inherit' });
  if (unpacked.status !== 0) throw new Error('The main package did not unpack');
  rmSync(plain);
  writeFileSync(resolve(main, 'package.json'), JSON.stringify(publishedManifest(root), null, 2) + '\n');
  tarballs.set(root.name, pack(main));
  if (values['pack-only']) {
    for (const tarball of tarballs.values()) console.log(tarball);
    process.exit(0);
  }

  const local = new Map([...tarballs].map(([name, tarball]) => [name, tarballIntegrity(readFileSync(tarball))]));
  // A version the registry does not have is E404. Any other failure leaves the answer unknown.
  const registry = new Map();
  for (const name of local.keys()) {
    const specifier = name + '@' + root.version;
    const viewed = spawnSync(npm, ['view', specifier, 'dist.integrity', '--json'], { encoding: 'utf8' });
    if (viewed.status === 0 && viewed.stdout.trim() !== '') registry.set(name, JSON.parse(viewed.stdout));
    else if (viewed.status !== 0 && !/E404/.test(viewed.stdout + viewed.stderr)) {
      throw new Error(`npm view ${specifier} failed:\n${viewed.stderr}`);
    }
  }
  const defects = registryDefects(local, registry);
  if (defects.length) {
    throw new Error('This release is already on the registry with other contents. Publish a new version.\n' + defects.join('\n'));
  }
  const published = new Set([...registry.keys()].map(name => name + '@' + root.version));
  for (const name of publishPlan(root.version, published, root.name)) {
    console.log(`${values['dry-run'] ? 'would publish' : 'publishing'} ${name}@${root.version} ${local.get(name)}`);
    if (!values['dry-run']) run(['publish', tarballs.get(name), '--access', 'public', '--provenance'], staging);
  }
}
