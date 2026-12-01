// Runs the install check of a platform package on official Node.js builds of every supported ABI:
// the oldest supported release of each line, which the addons were compiled against, and its newest.
// Usage: node scripts/smoke-prebuilt.mjs <main tarball> <platform tarball>
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeAbis } from './prebuilt-targets.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// Windows ships a tar that also reads zip archives. A shell's own tar may come first on the path.
const tar = process.platform === 'win32' ? resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe') : 'tar';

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
// Windows builds are zip archives with node.exe and npm at their root.
const windows = process.platform === 'win32';
for (const version of versions) {
  const name = `node-v${version}-${windows ? 'win' : process.platform}-${process.arch}`;
  const bin = windows ? resolve(runtimes, name) : resolve(runtimes, name, 'bin');
  if (!existsSync(resolve(bin, windows ? 'node.exe' : 'node'))) {
    const archive = name + (windows ? '.zip' : '.tar.gz');
    const response = await fetch(`https://nodejs.org/dist/v${version}/${archive}`);
    if (!response.ok) throw new Error(`${archive}: HTTP ${response.status}`);
    writeFileSync(resolve(runtimes, archive), Buffer.from(await response.arrayBuffer()));
    // The tar of Windows reads zip archives. A relative name keeps C: from being read as a remote host.
    const unpacked = spawnSync(tar, ['-xf', archive], { cwd: runtimes, stdio: 'inherit' });
    if (unpacked.status !== 0) throw new Error(`${archive} did not unpack`);
  }
  // The variable is spelled Path on Windows, and the shell there takes forward slashes.
  const path = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const posix = file => file.replaceAll('\\', '/');
  const checked = spawnSync('sh', [resolve(root, 'scripts/smoke-installed.sh'), ...tarballs].map(posix), {
    stdio: 'inherit', env: { ...process.env, [path]: bin + delimiter + process.env[path] },
  });
  if (checked.status !== 0) throw new Error(`The install check failed on Node.js ${version}`);
}
