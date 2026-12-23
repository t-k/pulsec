#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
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

const HELP_TEXT = `Usage: pulsec-minify [options] [file|-]

Reads <file>, or stdin when it is omitted or "-", and writes minified JavaScript to stdout.

Options:
  -o, --out <file>       Write output to <file>
  --module               Treat the input as an ES module
  --no-mangle            Keep identifier names
  --no-syntax            Keep syntax as written
  --keep-legal           Keep legal comments
  --define <K=V>         Replace identifier K with expression V (repeatable, or --define:<K=V>)
  -V, --version          Show the version
  -h, --help             Show this help
`;

function normalizeArgs(rawArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--') return out.concat(rawArgs.slice(i));
    if (a.startsWith('--define:')) out.push(`--define=${a.slice('--define:'.length)}`);
    else out.push(a);
  }
  return out;
}

try {
  const { values, positionals } = parseArgs({
    args: normalizeArgs(process.argv.slice(2)),
    strict: true,
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      module: { type: 'boolean', default: false },
      'no-mangle': { type: 'boolean', default: false },
      'no-syntax': { type: 'boolean', default: false },
      'keep-legal': { type: 'boolean', default: false },
      define: { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'V', default: false },
    },
  });

  if (values.version) {
    const { name, version } = require('../../package.json') as { name: string; version: string };
    process.stdout.write(`${name} ${version}\n`);
    process.exit(0);
  }
  if (values.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (positionals.length > 1) {
    console.error(`pulsec-minify: expected one input file, received ${positionals.length}. Run with --help for usage.`);
    process.exit(2);
  }

  const opts: CliOptions = {};
  if (values.module) opts.module = true;
  if (values['no-mangle']) opts.identifiers = false;
  if (values['no-syntax']) opts.syntax = false;
  if (values['keep-legal']) opts.keepLegalComments = true;
  for (const pair of values.define ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) {
      console.error(`pulsec-minify: invalid --define value "${pair}" (expected KEY=VALUE)`);
      process.exit(2);
    }
    (opts.define ??= {})[pair.slice(0, eq)] = pair.slice(eq + 1);
  }

  const file = positionals[0];
  const input = file !== undefined && file !== '-' ? fs.readFileSync(file) : fs.readFileSync(0);
  const res = minify(input, opts);
  if (values.out !== undefined) {
    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(values.out, res.code, 'utf8');
  } else {
    process.stdout.write(res.code);
  }
} catch (err: unknown) {
  console.error(`pulsec-minify: ${err instanceof Error ? err.message : String(err)}`);
  const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
  process.exitCode = typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
}
