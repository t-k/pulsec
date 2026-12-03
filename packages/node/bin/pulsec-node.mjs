#!/usr/bin/env node

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from '../src/index.mjs';

const args = process.argv.slice(2);
let mode = 'transform';
let sourceMap = false;
let entry = null;
const scriptArgs = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (entry !== null) {
    scriptArgs.push(arg);
    continue;
  }
  if (arg === '--help' || arg === '-h') {
    console.log(
      'Usage:\n' +
      '  pulsec-node [--strip] [--sourcemap] <entry.ts> [args...]',
    );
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

const entryPath = path.resolve(entry);
register({ mode, sourceMap });
process.argv = [process.argv[0], entryPath, ...scriptArgs];

await import(pathToFileURL(entryPath).href);
