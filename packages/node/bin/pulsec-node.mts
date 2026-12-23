#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
let mode: 'transform' | 'strip' = 'transform';
let sourceMap = false;
let entry: string | null = null;
const scriptArgs: string[] = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (entry !== null) {
    scriptArgs.push(arg);
    continue;
  }
  if (arg === '--help' || arg === '-h') {
    console.log(
      'Usage:\n' +
      '  pulsec-node [--strip] [--sourcemap] <entry.ts> [args...]\n' +
      '  pulsec-node --version',
    );
    process.exit(0);
  } else if (arg === '--version' || arg === '-V') {
    const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    console.log(`${name} ${version}`);
    process.exit(0);
  } else if (arg === '--strip') {
    mode = 'strip';
  } else if (arg === '--sourcemap' || arg === '--source-map') {
    sourceMap = true;
  } else if (arg === '--') {
    if (i + 1 < args.length) {
      entry = args[++i];
      for (let j = i + 1; j < args.length; j++) scriptArgs.push(args[j]);
    }
    break;
  } else if (arg.startsWith('-')) {
    console.error(`Unknown option: ${arg}`);
    process.exit(1);
  } else {
    entry = arg;
  }
}

if (!entry) {
  console.error('Usage: pulsec-node [--strip] [--sourcemap] <entry.ts> [args...]');
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registerUrl = pathToFileURL(path.resolve(__dirname, '../register.mjs')).href;
const entryPath = path.resolve(entry);

// Launch target as the real Node.js entry point so `import.meta.main` is true.
const res = spawnSync(
  process.execPath,
  ['--import', registerUrl, entryPath, ...scriptArgs],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      PULSEC_NODE_MODE: mode,
      PULSEC_NODE_SOURCEMAP: sourceMap ? '1' : '0',
    },
  },
);

if (res.signal) {
  process.kill(process.pid, res.signal);
}
process.exit(res.status ?? 1);
