#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { buildDeclarations, emitProject } from '../src/index.mjs';

function printDiagnostics(diagnostics) {
  for (const d of diagnostics) {
    console.error(`${d.file} [${d.start}..${d.end}] (${d.code}) ${d.message}`);
  }
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      bundle: { type: 'boolean' },
      out: { type: 'string', short: 'o' },
      'out-dir': { type: 'string' },
      'root-dir': { type: 'string' },
      tsconfig: { type: 'string', short: 'p' },
      external: { type: 'string', multiple: true },
      concurrency: { type: 'string', short: 'j' },
      banner: { type: 'string' },
      footer: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(
      'Usage:\n' +
      '  pulsec-dts --bundle [--out FILE | --out-dir DIR] [--tsconfig FILE] [--external PKG]... [--concurrency N] <entries...>\n' +
      '  pulsec-dts --out-dir DIR [--root-dir DIR] [--tsconfig FILE] [--concurrency N] <files-or-dirs...>',
    );
    process.exit(0);
  }

  const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : undefined;
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    throw new Error('--concurrency must be a positive integer');
  }

  if (values.bundle) {
    if (positionals.length === 0) throw new Error('--bundle requires one or more entry files');
    if (values.out && positionals.length > 1) {
      throw new Error('--out can only be used with a single entry; use --out-dir for multiple entries');
    }
    if (!values.out && !values['out-dir'] && positionals.length > 1) {
      throw new Error('Multiple --bundle entries require --out-dir DIR');
    }
    const res = await buildDeclarations({
      bundle: true,
      entries: positionals,
      out: values.out,
      outDir: values['out-dir'],
      tsconfig: values.tsconfig,
      external: values.external,
      concurrency,
      banner: values.banner,
      footer: values.footer,
    });
    if (res.diagnostics.length > 0) {
      printDiagnostics(res.diagnostics);
      process.exitCode = 1;
    } else if (!values.out && !values['out-dir']) {
      const onlyKey = Object.keys(res.entries)[0];
      process.stdout.write(res.entries[onlyKey].code);
    }
  } else {
    if (positionals.length === 0 && !values.tsconfig) {
      throw new Error('Expected one or more TypeScript files/directories or --tsconfig');
    }
    const res = await emitProject({
      inputs: positionals.length > 0 ? positionals : undefined,
      outDir: values['out-dir'],
      rootDir: values['root-dir'],
      tsconfig: values.tsconfig,
      concurrency,
      banner: values.banner,
      footer: values.footer,
    });
    if (res.diagnostics.length > 0) {
      printDiagnostics(res.diagnostics);
      process.exitCode = 1;
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
