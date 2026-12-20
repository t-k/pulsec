#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type * as MinifierApi from '../index.js';

const require = createRequire(import.meta.url);
const { minify } = require('../index.cjs') as typeof MinifierApi;

interface CliOptions {
  module?: boolean;
  identifiers?: boolean;
  syntax?: boolean;
  keepLegalComments?: boolean;
  define?: Record<string, string>;
}

const args = process.argv.slice(2);
let file: string | null = null;
let out: string | null = null;
const opts: CliOptions = {};

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o' || a === '--out') {
    out = args[++i];
  } else if (a === '--module') {
    opts.module = true;
  } else if (a === '--no-mangle') {
    opts.identifiers = false;
  } else if (a === '--no-syntax') {
    opts.syntax = false;
  } else if (a === '--keep-legal') {
    opts.keepLegalComments = true;
  } else if (a === '--define' && i + 1 < args.length) {
    const rest = args[++i];
    const eq = rest.indexOf('=');
    if (eq > 0) {
      opts.define = opts.define || {};
      opts.define[rest.slice(0, eq)] = rest.slice(eq + 1);
    }
  } else if (a.startsWith('--define:')) {
    const rest = a.slice('--define:'.length);
    const eq = rest.indexOf('=');
    if (eq > 0) {
      opts.define = opts.define || {};
      opts.define[rest.slice(0, eq)] = rest.slice(eq + 1);
    }
  } else if (!file) {
    file = a;
  }
}

const input = file && file !== '-' ? fs.readFileSync(file) : fs.readFileSync(0);
const res = minify(input, opts);
if (out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, res.code, 'utf8');
} else {
  process.stdout.write(res.code);
}
