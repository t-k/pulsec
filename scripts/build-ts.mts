#!/usr/bin/env node
// Compiles erasable TypeScript sources (.mts -> .mjs, .cts -> .cjs, .ts -> .js) into dist/ directories.
// Dogfoods pulsec's native compiler when built, and falls back to Node's built-in
// stripTypeScriptTypes() during bootstrap (e.g., before native addons are compiled).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const strict = process.env.PULSEC_TS_STRICT === '1';
const bootstrap = process.env.PULSEC_TS_BOOTSTRAP === '1';
const onlyPkg = (() => {
  const idx = process.argv.indexOf('--package');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();

function loadPulsecCompile() {
  if (bootstrap) {
    if (strict) {
      throw new Error('[build-ts] PULSEC_TS_STRICT=1 cannot be combined with PULSEC_TS_BOOTSTRAP=1');
    }
    return null;
  }
  const entry = join(rootDir, 'dist', 'compiler.cjs');
  if (!existsSync(entry)) {
    if (strict) {
      throw new Error(`[build-ts] PULSEC_TS_STRICT=1 requires ${entry}`);
    }
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req(entry);
    if (typeof mod?.compile === 'function') return mod.compile;
    if (strict) {
      throw new Error(`[build-ts] PULSEC_TS_STRICT=1: ${entry} does not export compile()`);
    }
  } catch (err) {
    if (strict) throw err;
    // fall through to bootstrap stripTypeScriptTypes
  }
  return null;
}

const pulsecCompile = loadPulsecCompile();
let pulsecCount = 0;
let bootstrapCount = 0;

function transpileFile(sourcePath, code) {
  if (pulsecCompile) {
    try {
      const res = pulsecCompile(code, {
        file: sourcePath,
        target: 'esnext',
      });
      if (res && typeof res.code === 'string') {
        pulsecCount++;
        return res.code;
      }
      if (strict) {
        throw new Error(`[build-ts] PULSEC_TS_STRICT=1: pulsec returned no code for ${sourcePath}`);
      }
    } catch (err) {
      if (strict) {
        throw new Error(`[build-ts] PULSEC_TS_STRICT=1: pulsec failed for ${sourcePath}: ${err?.message ?? err}`, { cause: err });
      }
      // fall back to Node built-in stripTypeScriptTypes
    }
  }
  bootstrapCount++;
  return stripTypeScriptTypes(code, { mode: 'strip' });
}

function collectTsFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.[mc]?ts$/.test(entry.name) && !/\.d\.[mc]?ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function toOutputRel(rel) {
  return rel.replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs').replace(/\.ts$/, '.js');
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

function stageTarget({ name, srcDir, binDir, distDir, scriptFiles = [] }) {
  const srcFiles = collectTsFiles(srcDir);
  const binFiles = collectTsFiles(binDir);
  const assetFiles = collectAssetFiles(srcDir);
  if (srcFiles.length === 0 && binFiles.length === 0 && assetFiles.length === 0 && scriptFiles.length === 0) return null;

  const stagingDir = join(dirname(distDir), `dist.__staging_${process.pid}`);
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });

  try {
    // The WASM builder supplies these alongside the transpiled ESM entry.
    if (name === 'wasm') {
      for (const artifact of ['acorn.mjs', 'pulsec.wasm']) {
        const source = join(distDir, artifact);
        if (existsSync(source)) copyFileSync(source, join(stagingDir, artifact));
      }
    }
    let count = 0;
    for (const file of assetFiles) {
      const rel = relative(srcDir, file);
      const outPath = join(stagingDir, rel);
      mkdirSync(dirname(outPath), { recursive: true });
      copyFileSync(file, outPath);
    }
    for (const file of srcFiles) {
      const rel = toOutputRel(relative(srcDir, file));
      const outPath = join(stagingDir, rel);
      mkdirSync(dirname(outPath), { recursive: true });
      const outCode = transpileFile(file, readFileSync(file, 'utf8'));
      writeFileSync(outPath, outCode, 'utf8');
      if (name === 'wasm' && rel === 'index.mjs') {
        // Keep the CommonJS wrapper in sync with packages/wasm/native/build.mts.
        const cjs = outCode.replace('export async function init', 'exports.init = async function init')
          .replace('import.meta.url', "require('node:url').pathToFileURL(__filename)");
        writeFileSync(join(stagingDir, 'index.cjs'), cjs, 'utf8');
      }
      count++;
    }
    for (const file of binFiles) {
      const rel = toOutputRel(relative(binDir, file));
      const outPath = join(stagingDir, 'bin', rel);
      mkdirSync(dirname(outPath), { recursive: true });
      const outCode = transpileFile(file, readFileSync(file, 'utf8'));
      writeFileSync(outPath, outCode, 'utf8');
      if (process.platform === 'win32') {
        try {
          chmodSync(outPath, 0o755);
        } catch {}
      } else {
        chmodSync(outPath, 0o755);
      }
      count++;
    }
    for (const relScript of scriptFiles) {
      const srcPath = join(rootDir, relScript);
      if (!existsSync(srcPath)) continue;
      const outRel = toOutputRel(relScript);
      const outPath = join(stagingDir, outRel);
      mkdirSync(dirname(outPath), { recursive: true });
      const outCode = transpileFile(srcPath, readFileSync(srcPath, 'utf8'))
        .replaceAll('./native-simd-source.mts', './native-simd-source.mjs');
      writeFileSync(outPath, outCode, 'utf8');
      count++;
    }
    return { distDir, stagingDir, count };
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

const targets = [
  {
    name: 'pulsec',
    srcDir: join(rootDir, 'src'),
    binDir: join(rootDir, 'bin'),
    distDir: join(rootDir, 'dist'),
    scriptFiles: [
      'scripts/install.mts',
      'scripts/build-compiler.mts',
      'scripts/native-simd-source.mts',
    ],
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

const staged = [];
let total = 0;
try {
  for (const target of targets) {
    if (onlyPkg && target.name !== onlyPkg) continue;
    const result = stageTarget(target);
    if (result) {
      staged.push(result);
      total += result.count;
    }
  }
  for (const { distDir, stagingDir } of staged) {
    rmSync(distDir, { recursive: true, force: true });
    renameSync(stagingDir, distDir);
  }
} finally {
  for (const { stagingDir } of staged) {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (total > 0) {
  console.log(`[build-ts] compiled ${total} file(s) (${pulsecCount} pulsec, ${bootstrapCount} bootstrap)`);
}
