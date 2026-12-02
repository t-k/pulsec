#!/usr/bin/env node

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bundleDeclarations, emitDeclarations } from '../src/dts.mjs';

function collectTsFiles(targets) {
  const out = [];
  const walk = p => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        walk(join(p, entry.name));
      }
    } else if (st.isFile() && /\.(?:[cm]?ts|tsx)$/i.test(p) && !/\.d\.(?:[cm]?ts|tsx)$/i.test(p)) {
      out.push(p);
    }
  };
  for (const t of targets) walk(resolve(t));
  out.sort();
  return out;
}

function toDtsPath(filePath) {
  return filePath
    .replace(/\.mts$/i, '.d.mts')
    .replace(/\.cts$/i, '.d.cts')
    .replace(/\.tsx?$/i, '.d.ts');
}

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
      concurrency: { type: 'string', short: 'j' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(
      'Usage:\n' +
      '  pulsec-dts --bundle [--out FILE] [--concurrency N] <entry.ts>\n' +
      '  pulsec-dts --out-dir DIR [--root-dir DIR] [--concurrency N] <files-or-dirs...>',
    );
    process.exit(0);
  }

  const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : undefined;
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    throw new Error('--concurrency must be a positive integer');
  }

  if (values.bundle) {
    if (positionals.length !== 1) throw new Error('--bundle requires exactly one entry file');
    const result = await bundleDeclarations({ entry: positionals[0], concurrency });
    if (result.code === null) {
      printDiagnostics(result.diagnostics);
      process.exitCode = 1;
    } else if (values.out) {
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, result.code, 'utf8');
    } else {
      process.stdout.write(result.code);
    }
  } else {
    if (positionals.length === 0) throw new Error('Expected one or more TypeScript files or directories');
    if (!values['out-dir']) throw new Error('Expected --out-dir DIR (or use --bundle for single-file rollup)');
    const files = collectTsFiles(positionals);
    const rootDir = resolve(values['root-dir'] ?? (positionals.length === 1 && statSync(resolve(positionals[0])).isDirectory() ? positionals[0] : process.cwd()));
    const outDir = resolve(values['out-dir']);
    const entries = files.map(f => ({ file: f.replaceAll('\\', '/'), source: readFileSync(f) }));
    const results = await emitDeclarations(entries, { concurrency });
    let failed = false;
    for (let i = 0; i < files.length; i++) {
      const r = results[i];
      if (r.code === null || r.diagnostics.length > 0) {
        printDiagnostics(r.diagnostics);
        failed = true;
        continue;
      }
      const rel = relative(rootDir, files[i]);
      const dest = resolve(outDir, toDtsPath(rel));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, r.code, 'utf8');
    }
    if (failed) process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
