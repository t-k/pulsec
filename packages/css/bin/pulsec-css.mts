#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import type * as CssApi from '../index.js';

const require = createRequire(import.meta.url);
const { bundleCss } = require('../index.cjs') as typeof CssApi;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      minify: { type: 'boolean', short: 'm' },
      'keep-legal': { type: 'boolean' },
      outfile: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !positionals.length) {
    console.log('Usage: pulsec-css [--minify] [--keep-legal] [-o outfile] entry.css ...');
    if (!values.help) process.exitCode = 1;
  } else {
    const { code } = bundleCss({
      entries: positionals,
      outdir: values.outfile ? path.dirname(values.outfile) : process.cwd(),
      minify: values.minify,
      keepLegalComments: values['keep-legal'],
    });
    if (values.outfile) fs.writeFileSync(values.outfile, code);
    else process.stdout.write(code);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
