#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { minify } from '../src/index.mjs';

const args = process.argv.slice(2);
let file = null;
let out = null;
const opts = {};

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
