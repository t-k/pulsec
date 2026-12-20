#!/usr/bin/env node
// Compiles erasable TypeScript sources (.mts -> .mjs, .cts -> .cjs) into dist/ directories.
// Dogfoods pulsec's native compiler when built, and falls back to Node's built-in
// stripTypeScriptTypes() during bootstrap (e.g., before native addons are compiled).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clean = process.argv.includes('--clean');
const onlyPkg = (() => {
  const idx = process.argv.indexOf('--package');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();

function loadPulsecCompile() {
  if (process.env.PULSEC_TS_BOOTSTRAP === '1') return null;
  const candidates = [
    join(rootDir, 'dist', 'compiler.cjs'),
  ];
  for (const entry of candidates) {
    if (!existsSync(entry)) continue;
    try {
      const req = createRequire(import.meta.url);
      const mod = req(entry);
      if (typeof mod?.compile === 'function') return mod.compile;
    } catch {
      // fall through to bootstrap stripTypeScriptTypes
    }
  }
  return null;
}

const pulsecCompile = loadPulsecCompile();

function transpileFile(sourcePath, code) {
  if (pulsecCompile) {
    try {
      const res = pulsecCompile(code, {
        filename: sourcePath,
        target: 'esnext',
      });
      if (res && typeof res.code === 'string') return res.code;
    } catch {
      // fall back to Node built-in stripTypeScriptTypes
    }
  }
  return stripTypeScriptTypes(code, { mode: 'strip' });
}

function collectTsFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.[mc]ts$/.test(entry.name) && !/\.d\.[mc]ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function collectAssetFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectAssetFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(full);
    }
  }
  return out.sort();
}

function buildTarget({ name, srcDir, binDir, distDir }) {
  const srcFiles = collectTsFiles(srcDir);
  const binFiles = collectTsFiles(binDir);
  const assetFiles = collectAssetFiles(srcDir);
  if (srcFiles.length === 0 && binFiles.length === 0 && assetFiles.length === 0) return 0;

  if (clean) {
    rmSync(distDir, { recursive: true, force: true });
  }
  let count = 0;
  for (const file of assetFiles) {
    const rel = relative(srcDir, file);
    const outPath = join(distDir, rel);
    mkdirSync(dirname(outPath), { recursive: true });
    copyFileSync(file, outPath);
  }
  for (const file of srcFiles) {
    const rel = relative(srcDir, file).replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs');
    const outPath = join(distDir, rel);
    mkdirSync(dirname(outPath), { recursive: true });
    const outCode = transpileFile(file, readFileSync(file, 'utf8'));
    writeFileSync(outPath, outCode, 'utf8');
    count++;
  }
  for (const file of binFiles) {
    const rel = relative(binDir, file).replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs');
    const outPath = join(distDir, 'bin', rel);
    mkdirSync(dirname(outPath), { recursive: true });
    const outCode = transpileFile(file, readFileSync(file, 'utf8'));
    writeFileSync(outPath, outCode, 'utf8');
    try {
      chmodSync(outPath, 0o755);
    } catch {}
    count++;
  }
  return count;
}

const targets = [
  {
    name: 'pulsec',
    srcDir: join(rootDir, 'src'),
    binDir: join(rootDir, 'bin'),
    distDir: join(rootDir, 'dist'),
  },
];

const packagesDir = join(rootDir, 'packages');
if (existsSync(packagesDir)) {
  for (const dir of readdirSync(packagesDir).sort()) {
    const pkgRoot = join(packagesDir, dir);
    if (!existsSync(join(pkgRoot, 'package.json'))) continue;
    targets.push({
      name: dir,
      srcDir: join(pkgRoot, 'src'),
      binDir: join(pkgRoot, 'bin'),
      distDir: join(pkgRoot, 'dist'),
    });
  }
}

let total = 0;
for (const target of targets) {
  if (onlyPkg && target.name !== onlyPkg) continue;
  total += buildTarget(target);
}
if (total > 0) {
  console.log(`[build-ts] compiled ${total} file(s) using ${pulsecCompile ? 'pulsec' : 'node:stripTypeScriptTypes'}`);
}
