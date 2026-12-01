// Builds the prebuilt platform package for the machine this runs on: the Node-API addon once, and the
// addons that call V8 once per supported Node.js ABI, each against that release line's pinned headers.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { addons, nodeAbis, packageFiles, packageManifest, packageName, targets } from './prebuilt-targets.mjs';

const { values } = parseArgs({ options: {
  // The directory that receives one directory per target.
  out: { type: 'string' },
} });
const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

function hostTarget() {
  const libc = process.platform !== 'linux' ? undefined :
    process.report.getReport().header.glibcVersionRuntime === undefined ? 'musl' : 'glibc';
  const target = targets.find(target => target.os === process.platform && target.cpu === process.arch && target.libc === libc);
  if (!target) throw new Error(`No prebuilt target for ${process.platform} ${process.arch}${libc ? ' ' + libc : ''}`);
  return target;
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
}

// Returns the include directory of a release's headers, downloading them on first use. The archive
// must match the pinned digest, and its ABI the one the release line is listed under.
async function nodeHeaders({ version, headers, modules }) {
  const cache = resolve(root, 'build/node-headers');
  const include = resolve(cache, `node-v${version}/include/node`);
  if (!existsSync(resolve(include, 'node_api.h'))) {
    const url = `https://nodejs.org/dist/v${version}/node-v${version}-headers.tar.gz`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const archive = Buffer.from(await response.arrayBuffer());
    const digest = createHash('sha256').update(archive).digest('hex');
    if (digest !== headers) throw new Error(`${url}: SHA-256 ${digest} is not the pinned ${headers}`);
    mkdirSync(cache, { recursive: true });
    const file = resolve(cache, `node-v${version}-headers.tar.gz`);
    writeFileSync(file, archive);
    try {
      run('tar', ['-xzf', file, '-C', cache]);
    } finally {
      rmSync(file, { force: true });
    }
  }
  const declared = /^#define NODE_MODULE_VERSION (\d+)$/m.exec(readFileSync(resolve(include, 'node_version.h'), 'utf8'))?.[1];
  if (declared !== modules) throw new Error(`Node.js ${version} has ABI ${declared}, not ${modules}`);
  return include;
}

const target = hostTarget();
const output = resolve(root, values.out ?? 'build/prebuilt', target.name);
const staging = output + '.staging';
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
try {
  const environment = { ...process.env };
  if (process.platform === 'linux') environment.PULSEC_CXX_LDFLAGS ??= '-static-libstdc++ -static-libgcc';
  // The oldest macOS that a supported Node.js release runs on.
  if (process.platform === 'darwin') environment.MACOSX_DEPLOYMENT_TARGET ??= '11.0';
  for (const [index, abi] of nodeAbis.entries()) {
    const built = resolve(staging, '.abi' + abi.modules);
    run(process.execPath, [resolve(root, 'scripts/build-compiler.mjs'), '--out', built], {
      cwd: root, env: { ...environment, PULSEC_NODE_INCLUDE: await nodeHeaders(abi) },
    });
    // The build leaves the V8 addon out when its compilation fails. A package without it is incomplete.
    for (const name of addons) {
      if (!existsSync(resolve(built, name))) throw new Error(`${name} was not built for ABI ${abi.modules}`);
    }
    mkdirSync(resolve(staging, 'abi' + abi.modules));
    if (index === 0) renameSync(resolve(built, 'compiler.node'), resolve(staging, 'compiler.node'));
    for (const name of addons.slice(1)) renameSync(resolve(built, name), resolve(staging, 'abi' + abi.modules, name));
    rmSync(built, { recursive: true, force: true });
  }
  writeFileSync(resolve(staging, 'package.json'), JSON.stringify(packageManifest(target, manifest), null, 2) + '\n');
  writeFileSync(resolve(staging, 'README.md'), `# ${packageName(target)}

Prebuilt native addons of [pulsec](https://www.npmjs.com/package/pulsec) for \`${target.name}\`.
Install \`pulsec\`; it selects this package on a matching system.
`);
  copyFileSync(resolve(root, 'LICENSE'), resolve(staging, 'LICENSE'));
  for (const file of packageFiles()) {
    if (!existsSync(resolve(staging, file))) throw new Error(`${file} is missing from the package`);
  }
  // Loading is the one check that needs no other Node.js release: every addon this process can run must open.
  const loadable = nodeAbis.some(abi => abi.modules === process.versions.modules) ?
    packageFiles([{ modules: process.versions.modules }]) : ['compiler.node'];
  const opened = spawnSync(process.execPath, ['-e', `
    for (const file of ${JSON.stringify(loadable)}) {
      const addon = { exports: {} };
      process.dlopen(addon, ${JSON.stringify(staging)} + '/' + file);
      if (Object.keys(addon.exports).length === 0) throw new Error(file + ' exports nothing');
    }
  `], { encoding: 'utf8' });
  if (opened.status !== 0) throw new Error(opened.stderr || opened.error?.message);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(dirname(output), { recursive: true });
  renameSync(staging, output);
  console.log(output);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
