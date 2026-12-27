#!/usr/bin/env node

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type * as DtsApi from '../dts.js';

const require = createRequire(import.meta.url);
const { bundleDeclarations, emitDeclarations } = require('../dts.cjs') as typeof DtsApi;

function outputPathKey(outDir: string): (dest: string) => string {
  const probe = mkdtempSync(join(outDir, '.pulsec-case-'));
  try {
    const alternate = join(outDir, basename(probe).replace('.pulsec-', '.PULSEC-'));
    return existsSync(alternate) ? dest => dest.toLowerCase() : dest => dest;
  } finally {
    rmdirSync(probe);
  }
}

function isWithinDir(baseReal: string, targetPath: string): boolean {
  const rel = relative(baseReal, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function collectTsFiles(targets: string[]): string[] {
  const out: string[] = [];
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();

  const walk = (p: string): void => {
    const st = statSync(p);
    if (st.isDirectory()) {
      const realDir = realpathSync(p);
      if (seenDirs.has(realDir)) return;
      seenDirs.add(realDir);
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        walk(join(p, entry.name));
      }
    } else if (st.isFile() && /\.(?:[cm]?ts|tsx)$/i.test(p) && !/\.d\.(?:[cm]?ts|tsx)$/i.test(p)) {
      const realFile = realpathSync(p);
      if (!seenFiles.has(realFile)) {
        seenFiles.add(realFile);
        out.push(realFile);
      }
    }
  };
  for (const t of targets) walk(resolve(t));
  out.sort();
  return out;
}

function toDtsPath(filePath: string): string {
  return filePath
    .replace(/\.mts$/i, '.d.mts')
    .replace(/\.cts$/i, '.d.cts')
    .replace(/\.tsx?$/i, '.d.ts');
}

function checkOutputParents(outputs: Map<string, string>): void {
  for (const dest of outputs.keys()) {
    for (let parent = dirname(dest); parent !== dirname(parent); parent = dirname(parent)) {
      if (outputs.has(parent)) {
        throw new Error(`Output path collision: ${parent} is also a directory required by ${dest}`);
      }
    }
  }
}

function checkOutputIdentity(seen: Map<string, string>, dest: string): void {
  const stat = statSync(dest, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) throw new Error(`Output path collision: ${dest} is a directory`);
  const key = `${stat.dev}:${stat.ino}`;
  if (seen.has(key)) {
    throw new Error(`Output path collision via hard link: ${seen.get(key)} and ${dest} refer to the same file`);
  }
  seen.set(key, dest);
}

function resolveCanonicalDest(outDirReal: string, destPath: string): string {
  let ancestor = destPath;
  while (ancestor !== outDirReal && !existsSync(ancestor)) {
    ancestor = dirname(ancestor);
  }
  return join(realpathSync(ancestor), relative(ancestor, destPath));
}

function assertSafeOutputTarget(outDirReal: string, destPath: string): void {
  if (!isWithinDir(outDirReal, destPath)) {
    throw new Error(`Refusing to write outside --out-dir: ${destPath}`);
  }
  // Walk existing ancestors up to outDirReal and reject any symlink pointing outside outDirReal.
  let cur = destPath;
  while (cur !== outDirReal && cur !== dirname(cur)) {
    if (existsSync(cur)) {
      const lst = lstatSync(cur);
      if (cur !== destPath && !statSync(cur).isDirectory()) throw new Error(`Output path collision: ${cur} is not a directory`);
      if (lst.isSymbolicLink()) {
        const real = realpathSync(cur);
        if (real !== outDirReal && !isWithinDir(outDirReal, real)) {
          throw new Error(`Refusing to follow symlink escaping --out-dir: ${cur}`);
        }
      }
    }
    cur = dirname(cur);
  }
}

function printDiagnostics(diagnostics: DtsApi.CompileDiagnostic[]): void {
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
      '  pulsec dts --bundle [--out FILE] [--concurrency N] <entry.ts>\n' +
      '  pulsec dts --out-dir DIR [--root-dir DIR] [--concurrency N] <files-or-dirs...>',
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
      checkOutputIdentity(new Map(), outPath);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, result.code, 'utf8');
    } else {
      process.stdout.write(result.code);
    }
  } else {
    if (positionals.length === 0) throw new Error('Expected one or more TypeScript files or directories');
    if (!values['out-dir']) throw new Error('Expected --out-dir DIR (or use --bundle for single-file rollup)');
    const files = collectTsFiles(positionals);
    if (files.length === 0) {
      throw new Error('No non-declaration TypeScript files found in specified inputs');
    }

    const rawRootDir = resolve(values['root-dir'] ?? (positionals.length === 1 && statSync(resolve(positionals[0])).isDirectory() ? positionals[0] : process.cwd()));
    const rootDirReal = realpathSync(rawRootDir);
    const outDir = resolve(values['out-dir']);
    mkdirSync(outDir, { recursive: true });
    const outDirReal = realpathSync(outDir);

    // Pre-validate all input/output paths and check for collisions before writing anything.
    const planned: Array<{ file: string; dest: string }> = [];
    const keyForOutput = outputPathKey(outDirReal);
    const seenDest = new Map<string, string>();
    const seenRealDest = new Map<string, string>();
    const seenInodes = new Map<string, string>();
    for (const f of files) {
      if (!isWithinDir(rootDirReal, f)) {
        throw new Error(`Input file is outside --root-dir (${rootDirReal}): ${f}`);
      }
      const rel = relative(rootDirReal, f);
      const dest = resolve(outDirReal, toDtsPath(rel));
      assertSafeOutputTarget(outDirReal, dest);
      const destKey = keyForOutput(dest);
      if (seenDest.has(destKey)) {
        throw new Error(`Output path collision: ${seenDest.get(destKey)} and ${f} both map to ${dest}`);
      }
      const canonicalDest = keyForOutput(resolveCanonicalDest(outDirReal, dest));
      if (seenRealDest.has(canonicalDest)) {
        throw new Error(`Output path collision via symlink: ${seenRealDest.get(canonicalDest)} and ${f} both map to ${canonicalDest}`);
      }
      seenDest.set(destKey, f);
      checkOutputIdentity(seenInodes, dest);
      seenRealDest.set(canonicalDest, f);
      planned.push({ file: f, dest });
    }

    checkOutputParents(seenDest);
    checkOutputParents(seenRealDest);
    const entries = planned.map(p => ({ file: p.file.replaceAll('\\', '/'), source: readFileSync(p.file) }));
    const results = await emitDeclarations(entries, { concurrency });

    let failed = false;
    for (let i = 0; i < planned.length; i++) {
      const r = results[i];
      if (r.code === null || r.diagnostics.length > 0) {
        printDiagnostics(r.diagnostics);
        failed = true;
      }
    }
    if (failed) {
      process.exitCode = 1;
    } else {
      for (let i = 0; i < planned.length; i++) {
        mkdirSync(dirname(planned[i].dest), { recursive: true });
        writeFileSync(planned[i].dest, results[i].code!, 'utf8');
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
