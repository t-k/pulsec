#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type {
  BuildDeclarationsOptions,
  BundleEntriesResult,
  CompileDiagnostic,
  EmitProjectOptions,
  EmitProjectResult,
} from '../src/bundler.cjs';

interface DtsCliModule {
  buildDeclarations(options: BuildDeclarationsOptions): Promise<(BundleEntriesResult & { written: string[] }) | EmitProjectResult>;
  emitProject(options: EmitProjectOptions): Promise<EmitProjectResult>;
}

const { buildDeclarations, emitProject } = (await import(new URL('../index.mjs', import.meta.url).href)) as DtsCliModule;
const { createDiagnosticFormatter } = (await import(new URL('../diagnostics.mjs', import.meta.url).href)) as typeof import('../src/diagnostics.mjs');

function printDiagnostics(diagnostics: CompileDiagnostic[]): void {
  const format = createDiagnosticFormatter(process.cwd());
  for (const d of diagnostics) console.error(format(d));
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
      version: { type: 'boolean', short: 'V' },
    },
  });

  if (values.help) {
    console.log(
      'Usage:\n' +
      '  pulsec-dts --bundle [--out FILE | --out-dir DIR] [--tsconfig FILE] [--external PKG]... [--concurrency N] <entries...>\n' +
      '  pulsec-dts --out-dir DIR [--root-dir DIR] [--tsconfig FILE] [--concurrency N] <files-or-dirs...>\n' +
      '  pulsec-dts --version',
    );
    process.exit(0);
  }
  if (values.version) {
    const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    console.log(`${name} ${version}`);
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
    } else if (!values.out && !values['out-dir'] && 'entries' in res) {
      const onlyKey = Object.keys(res.entries)[0];
      const code = res.entries[onlyKey]?.code;
      if (code !== null && code !== undefined) {
        process.stdout.write(code);
      }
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
