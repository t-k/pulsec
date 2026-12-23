#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import type * as CssApi from '../index.js';

const require = createRequire(import.meta.url);

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      minify: { type: 'boolean', short: 'm' },
      'keep-legal': { type: 'boolean' },
      outfile: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'V' },
    },
  });
  if (values.version && !values.help) {
    const { name, version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    console.log(`${name} ${version}`);
  } else if (values.help || !positionals.length) {
    console.log('Usage: pulsec-css [--minify] [--keep-legal] [-o outfile] entry.css ...\n       pulsec-css --version');
    if (!values.help) process.exitCode = 1;
  } else {
    // ネイティブのアドオンを読み込むので、実際に束ねるときまで読み込まない。
    const { bundleCss } = require('../index.cjs') as typeof CssApi;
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
