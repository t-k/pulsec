#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import type * as CompilerApi from '../index.js';

type CompileOptionsExt = CompilerApi.CompileOptions & {
  details?: boolean;
  validation?: string;
  cacheDir?: string;
  target?: string;
  module?: string;
  jsx?: string;
  mode?: string;
  sourceMap?: boolean;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
};

type CompileResultExt = CompilerApi.CompileResult & {
  details?: { fallback?: boolean; [key: string]: unknown };
  backend?: string;
  certification?: unknown;
  sourceMap?: unknown;
};

type DoctorDiagnostic = { severity?: string; [key: string]: unknown };
type DoctorReport = { diagnostics: DoctorDiagnostic[]; [key: string]: unknown };

const require = createRequire(import.meta.url);
const { compile, emitDeclaration } = require('../compiler.cjs') as {
  compile: (source: string | Uint8Array, options?: CompileOptionsExt) => CompileResultExt;
  emitDeclaration: (source: string | Uint8Array, options?: { file?: string }) => CompileResultExt;
};

if (process.argv[2] === 'dts') {
  process.argv.splice(2, 1);
  await import('./pulsec-dts.mjs');
} else if (process.argv[2] === 'doctor') {
  try {
    const { positionals, values } = parseArgs({
      args: process.argv.slice(3),
      allowPositionals: true,
      options: { json: { type: 'boolean' }, tsconfig: { type: 'string' } },
    });
    const project = require('../compiler-project.cjs') as {
      doctor: (options: { tsconfig?: string; files?: string[] }) => Promise<DoctorReport>;
    };
    const report = await project.doctor({
      tsconfig: values.tsconfig ?? (positionals.length || !existsSync('tsconfig.json') ? undefined : 'tsconfig.json'),
      files: positionals.length ? positionals : undefined,
    });
    console.log(values.json ? JSON.stringify(report) : JSON.stringify(report, null, 2));
    if (report.diagnostics.some(d => d.severity === 'error')) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        file: { type: 'string' },
        target: { type: 'string' },
        module: { type: 'string' },
        jsx: { type: 'string' },
        'source-map': { type: 'boolean' },
        strip: { type: 'boolean' },
        explain: { type: 'boolean' },
        validation: { type: 'string' },
        'cache-dir': { type: 'string' },
        dts: { type: 'boolean' },
        'experimental-decorators': { type: 'boolean' },
        'emit-decorator-metadata': { type: 'boolean' },
        'verbatim-module-syntax': { type: 'boolean' },
        'no-verbatim-module-syntax': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'V' },
      },
    });
    const verbatim = values['verbatim-module-syntax'];
    const elide = values['no-verbatim-module-syntax'];
    if (values.version) {
      const { name, version } = require('../../package.json') as { name: string; version: string };
      console.log(`${name} ${version}`);
    } else if (values.help) {
      console.log(
        'Usage:\n' +
        '  pulsec doctor [--json] [--tsconfig FILE] [files...]\n  pulsec [--dts] [--explain] [--validation strict] [--cache-dir DIR] [--target esnext|es2018|...] [--module preserve|esm|cjs] [--jsx automatic|classic|preserve|solid] [--source-map] [--strip] [--experimental-decorators [--emit-decorator-metadata]] [--verbatim-module-syntax|--no-verbatim-module-syntax] [--file NAME] <file|->\n' +
        '  pulsec dts --bundle [--out FILE] [--concurrency N] <entry.ts>\n' +
        '  pulsec dts --out-dir DIR [--root-dir DIR] [--concurrency N] <files-or-dirs...>\n\n' +
        'Options:\n' +
        '  --verbatim-module-syntax     Keep every import that is not marked `type` (default)\n' +
        '  --no-verbatim-module-syntax  Drop the imported names that only types read\n' +
        '  -V, --version                Show the version\n' +
        '  -h, --help                   Show this help',
      );
    } else {
      if (positionals.length !== 1) throw new Error('Expected one source filename or - for stdin');
      const [input] = positionals;
      const given = values.file ?? (input === '-' ? 'stdin.ts' : input);
      // The compiler reads a name with slashes. A backslash is a separator on Windows alone.
      const file = process.platform === 'win32' ? given.replaceAll('\\', '/') : given;
      const rawBytes = readFileSync(input === '-' ? 0 : input);
      if (values.dts && (values.explain || values.validation !== undefined || values['cache-dir'] !== undefined)) {
        throw new Error('--explain, --validation and --cache-dir require JavaScript emission');
      }
      if (verbatim && elide) throw new Error('--verbatim-module-syntax and --no-verbatim-module-syntax exclude each other');
      if (values.dts && (verbatim || elide)) {
        throw new Error('--verbatim-module-syntax and --no-verbatim-module-syntax require JavaScript emission');
      }
      const start = values.explain ? performance.now() : 0;
      const result = values.dts
        ? emitDeclaration(rawBytes, { file })
        : compile(rawBytes, {
            details: values.explain,
            validation: values.validation as CompileOptionsExt['validation'],
            cacheDir: values['cache-dir'],
            file,
            target: values.target as CompileOptionsExt['target'],
            module: values.module as CompileOptionsExt['module'],
            jsx: values.jsx as CompileOptionsExt['jsx'],
            mode: values.strip ? 'strip' : 'transform',
            sourceMap: values['source-map'],
            experimentalDecorators: values['experimental-decorators'],
            emitDecoratorMetadata: values['emit-decorator-metadata'],
            verbatimModuleSyntax: elide ? false : verbatim,
          });
      if (values.explain) {
        console.error(JSON.stringify({
          ...result.details,
          backend: result.backend,
          certification: result.certification,
          fallbackReason: result.details?.fallback
            ? `Native emission declined for target=${values.target ?? 'esnext'}, module=${values.module ?? 'preserve'} (${result.backend})`
            : undefined,
          inputBytes: rawBytes.length,
          elapsedMs: performance.now() - start,
          sourceMap: !!result.sourceMap,
          diagnostics: result.diagnostics.map(d => d.code),
        }));
      }
      if (result.code === null) {
        for (const diagnostic of result.diagnostics) {
          // The name is shown as it was given.
          const name = diagnostic.file === file ? given : diagnostic.file;
          console.error(`${name} [${diagnostic.start}..${diagnostic.end}] ${diagnostic.message}`);
        }
        process.exitCode = 1;
      } else {
        process.stdout.write(result.code);
        if (result.sourceMap) {
          const map = Buffer.from(JSON.stringify(result.sourceMap)).toString('base64');
          process.stdout.write(`\n//# sourceMappingURL=data:application/json;base64,${map}\n`);
        }
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
