// Publishes a release: every platform package, then the main package with those as exact optional
// dependencies. What the registry already has is skipped, so the job can be rerun after a failure.
// The order and the rerun are modelled in verification/tla/PublishPrebuilt.tla.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { optionalDependencies, packageFiles, packageManifest, packageName, publishPlan, targets } from './prebuilt-targets.mjs';

// Returns what keeps the built packages from being this release, one line per defect. `read` returns
// a file's text, or undefined for a file that does not exist.
export function packageDefects(root, read) {
  const defects = [];
  for (const target of targets) {
    const text = read(target.name + '/package.json');
    if (text === undefined) {
      defects.push(`${target.name}: no package was built`);
      continue;
    }
    const expected = packageManifest(target, root);
    const actual = JSON.parse(text);
    for (const field of ['name', 'version', 'os', 'cpu', 'libc', 'files']) {
      if (JSON.stringify(actual[field]) !== JSON.stringify(expected[field])) {
        defects.push(`${target.name}: ${field} is ${JSON.stringify(actual[field])}, not ${JSON.stringify(expected[field])}`);
      }
    }
    for (const file of packageFiles()) {
      if (read(target.name + '/' + file) === undefined) defects.push(`${target.name}: ${file} is missing`);
    }
  }
  return defects;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    // The directory that holds one built package directory per target.
    packages: { type: 'string' },
    'dry-run': { type: 'boolean' },
  } });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const manifestPath = resolve(root, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const packages = resolve(root, values.packages ?? 'build/prebuilt');
  // Existence is all that is asked of a binary here, so it is not read.
  const defects = packageDefects(manifest, file => {
    const path = resolve(packages, file);
    return !existsSync(path) ? undefined : file.endsWith('.json') ? readFileSync(path, 'utf8') : '';
  });
  if (defects.length) throw new Error('The platform packages are not complete:\n' + defects.join('\n'));

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // A version the registry does not have is E404. Any other failure leaves the answer unknown.
  const isPublished = specifier => {
    const viewed = spawnSync(npm, ['view', specifier, 'version', '--json'], { encoding: 'utf8' });
    if (viewed.status === 0) return viewed.stdout.trim() !== '';
    if (/E404/.test(viewed.stdout + viewed.stderr)) return false;
    throw new Error(`npm view ${specifier} failed:\n${viewed.stderr}`);
  };
  const names = [...targets.map(packageName), manifest.name];
  const published = new Set(names.map(name => name + '@' + manifest.version).filter(isPublished));
  const directories = new Map(targets.map(target => [packageName(target), resolve(packages, target.name)]));
  const flags = values['dry-run'] ? ['--dry-run'] : ['--provenance'];
  for (const name of publishPlan(manifest.version, published, manifest.name)) {
    if (name === manifest.name) {
      manifest.optionalDependencies = { ...manifest.optionalDependencies, ...optionalDependencies(manifest.version) };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    }
    const published = spawnSync(npm, ['publish', '--access', 'public', ...flags], {
      cwd: directories.get(name) ?? root, stdio: 'inherit',
    });
    if (published.status !== 0) throw new Error(`npm publish of ${name} failed`);
  }
}
