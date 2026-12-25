#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import type * as BundlerApi from '../index.js';

const require = createRequire(import.meta.url);
const { bundle } = require('../index.cjs') as typeof BundlerApi;

function normalizeArgs(rawArgs: string[]): string[] {
  const out: string[] = [];
  let stopOptions = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (stopOptions) {
      out.push(a);
      continue;
    }
    if (a === '--') {
      stopOptions = true;
      out.push(a);
    } else if (a.startsWith('--external:')) {
      out.push('--external', a.slice('--external:'.length));
    } else if (a.startsWith('--define:')) {
      out.push('--define', a.slice('--define:'.length));
    } else {
      out.push(a);
    }
  }
  return out;
}

const HELP_TEXT = `Usage: pulsec-bundle [options] <entry...>

Options:
  -o, --outdir <dir>     Write bundle output to <dir> (alias: --out-dir)
  -f, --format <fmt>     Output format: esm | cjs | iife
  --platform <name>      Where the bundle runs: node (default) | browser | neutral
  --conditions <c1,c2>   Extra package.json export conditions (repeatable)
  -m, --minify           Minify output
  --splitting            Enable code splitting
  --sourcemap            Emit source maps
  --no-treeshake         Disable tree shaking
  --global-name <name>   Global variable name for iife format
  --external <pkg>       Mark module as external (repeatable, or --external:<pkg>)
  --define <K=V>         Replace identifier K with expression V (repeatable, or --define:<K=V>)
  -V, --version          Show the version
  -h, --help             Show this help
`;

try {
  const { values, positionals } = parseArgs({
    args: normalizeArgs(process.argv.slice(2)),
    strict: true,
    allowPositionals: true,
    options: {
      outdir: { type: 'string', short: 'o' },
      'out-dir': { type: 'string' },
      format: { type: 'string', short: 'f' },
      platform: { type: 'string' },
      conditions: { type: 'string', multiple: true },
      minify: { type: 'boolean', short: 'm', default: false },
      splitting: { type: 'boolean', default: false },
      sourcemap: { type: 'boolean', default: false },
      'no-treeshake': { type: 'boolean', default: false },
      'global-name': { type: 'string' },
      external: { type: 'string', multiple: true },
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

  if (positionals.length === 0) {
    console.error('pulsec-bundle: missing entry file(s). Run with --help for usage.');
    process.exit(2);
  }

  const opts: BundlerApi.BundleOptions = { write: false, entries: positionals };
  const outDir = values.outdir ?? values['out-dir'];
  if (outDir !== undefined) {
    opts.outDir = outDir;
    opts.write = true;
  }
  if (values.format !== undefined) opts.format = values.format as BundlerApi.BundleFormat;
  if (values.platform !== undefined) opts.platform = values.platform as BundlerApi.BundlePlatform;
  if (values.conditions) {
    opts.conditions = values.conditions.flatMap((list) => list.split(',')).map((name) => name.trim()).filter(Boolean);
  }
  if (values.minify) opts.minify = true;
  if (values.splitting) opts.splitting = true;
  if (values.sourcemap) opts.sourceMap = true;
  if (values['no-treeshake']) opts.treeshake = false;
  if (values['global-name'] !== undefined) opts.globalName = values['global-name'];
  if (values.external && values.external.length > 0) opts.external = values.external;
  if (values.define && values.define.length > 0) {
    opts.define = {};
    for (const pair of values.define) {
      const eq = pair.indexOf('=');
      if (eq <= 0) {
        console.error(`pulsec-bundle: invalid --define value "${pair}" (expected KEY=VALUE)`);
        process.exit(2);
      }
      opts.define[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }

  const res = bundle(opts);
  if (!opts.write) {
    process.stdout.write(res.code);
  }
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
  process.exitCode = typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
}
