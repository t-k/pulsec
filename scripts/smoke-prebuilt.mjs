// Runs the install check of a platform package on official Node.js builds of every supported ABI:
// the oldest supported release of each line, which the addons were compiled against, and its newest.
// Usage: node scripts/smoke-prebuilt.mjs <main tarball> <platform tarball>
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeAbis } from './prebuilt-targets.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tarballs = process.argv.slice(2).map(path => resolve(path));
if (tarballs.length !== 2) throw new Error('Usage: node scripts/smoke-prebuilt.mjs <main tarball> <platform tarball>');

const releases = await (await fetch('https://nodejs.org/dist/index.json')).json();
const versions = new Set();
for (const { version } of nodeAbis) {
  versions.add(version);
  const major = version.split('.')[0];
  // The index lists the newest release first.
  versions.add(releases.find(release => release.version.startsWith('v' + major + '.')).version.slice(1));
}

const runtimes = resolve(root, 'build/node-runtimes');
mkdirSync(runtimes, { recursive: true });
for (const version of versions) {
  const name = `node-v${version}-${process.platform}-${process.arch}`;
  if (!existsSync(resolve(runtimes, name, 'bin/node'))) {
    const response = await fetch(`https://nodejs.org/dist/v${version}/${name}.tar.gz`);
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    const archive = resolve(runtimes, name + '.tar.gz');
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    const unpacked = spawnSync('tar', ['-xzf', archive, '-C', runtimes], { stdio: 'inherit' });
    if (unpacked.status !== 0) throw new Error(`${name} did not unpack`);
  }
  const checked = spawnSync('sh', [resolve(root, 'scripts/smoke-installed.sh'), ...tarballs], {
    stdio: 'inherit', env: { ...process.env, PATH: resolve(runtimes, name, 'bin') + delimiter + process.env.PATH },
  });
  if (checked.status !== 0) throw new Error(`The install check failed on Node.js ${version}`);
}
