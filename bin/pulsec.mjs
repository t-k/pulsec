#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { compile, emitDeclaration } from '../src/compiler.mjs';

if (process.argv[2] === 'dts') {
  process.argv.splice(2, 1);
  await import('./pulsec-dts.mjs');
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
      dts: { type: 'boolean' },
      'experimental-decorators': { type: 'boolean' },
      'emit-decorator-metadata': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(
      'Usage:\n' +
      '  pulsec [--dts] [--target esnext|es2018|...] [--module preserve|esm|cjs] [--jsx automatic|classic|preserve] [--source-map] [--strip] [--experimental-decorators [--emit-decorator-metadata]] [--file NAME] <file|->\n' +
      '  pulsec dts --bundle [--out FILE] [--concurrency N] <entry.ts>\n' +
      '  pulsec dts --out-dir DIR [--root-dir DIR] [--concurrency N] <files-or-dirs...>',
    );
  } else {
    if (positionals.length !== 1) throw new Error('Expected one source filename or - for stdin');
    const [input] = positionals;
    const given = values.file ?? (input === '-' ? 'stdin.ts' : input);
    // The compiler reads a name with slashes. A backslash is a separator on Windows alone.
    const file = process.platform === 'win32' ? given.replaceAll('\\', '/') : given;
    const rawBytes = readFileSync(input === '-' ? 0 : input);
    const result = values.dts
      ? emitDeclaration(rawBytes, { file })
      : compile(rawBytes, {
          file, target: values.target, module: values.module, jsx: values.jsx,
          mode: values.strip ? 'strip' : 'transform', sourceMap: values['source-map'],
          experimentalDecorators: values['experimental-decorators'], emitDecoratorMetadata: values['emit-decorator-metadata'],
        });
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
  console.error(error.message);
  process.exitCode = 1;
}
}
