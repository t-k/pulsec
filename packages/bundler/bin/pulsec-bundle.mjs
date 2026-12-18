#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { bundle } from '../src/index.mjs';

function normalizeArgs(rawArgs) {
  const out = [];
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
  -m, --minify           Minify output
  --splitting            Enable code splitting
  --sourcemap            Emit source maps
  --no-treeshake         Disable tree shaking
  --global-name <name>   Global variable name for iife format
  --external <pkg>       Mark module as external (repeatable, or --external:<pkg>)
  --define <K=V>         Replace identifier K with expression V (repeatable, or --define:<K=V>)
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
      minify: { type: 'boolean', short: 'm', default: false },
      splitting: { type: 'boolean', default: false },
      sourcemap: { type: 'boolean', default: false },
      'no-treeshake': { type: 'boolean', default: false },
      'global-name': { type: 'string' },
      external: { type: 'string', multiple: true },
      define: { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  if (positionals.length === 0) {
    console.error('pulsec-bundle: missing entry file(s). Run with --help for usage.');
    process.exit(2);
  }

  const opts = { write: false, entries: positionals };
  const outDir = values.outdir ?? values['out-dir'];
  if (outDir !== undefined) {
    opts.outDir = outDir;
    opts.write = true;
  }
  if (values.format !== undefined) opts.format = values.format;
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
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = err && typeof err.code === 'string' && err.code.startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
}
