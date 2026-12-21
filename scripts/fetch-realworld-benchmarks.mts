import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

const DEFAULT_MANIFEST = fileURLToPath(new URL('../verification/benchmarks/realworld.json', import.meta.url));
const DEFAULT_CACHE_DIR = resolve('build/benchmarks/realworld');

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function computeCorpusDigest(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  let totalBytes = 0;
  for (const entry of sorted) {
    hash.update(entry.path);
    hash.update('\0');
    hash.update(sha256(entry.bytes));
    hash.update('\n');
    totalBytes += entry.bytes.length;
  }
  return {
    fileCount: sorted.length,
    totalBytes,
    corpusSha256: hash.digest('hex'),
  };
}

function readTarString(buf, start, length) {
  let end = start;
  const limit = start + length;
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(start, end).toString('utf8');
}

function readTarOctal(buf, start, length) {
  const raw = readTarString(buf, start, length).trim();
  if (!raw) return 0;
  return Number.parseInt(raw, 8);
}

function parsePaxRecords(buf) {
  const records = Object.create(null);
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number.parseInt(buf.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > buf.length) break;
    const body = buf.subarray(space + 1, offset + len - 1).toString('utf8');
    const eq = body.indexOf('=');
    if (eq > 0) records[body.slice(0, eq)] = body.slice(eq + 1);
    offset += len;
  }
  return records;
}

export function extractTarGzEntries(gzBuffer, predicate) {
  const tar = gunzipSync(gzBuffer);
  const entries = [];
  let offset = 0;
  let pax = null;
  let gnuLongName = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    let empty = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) { empty = false; break; }
    }
    if (empty) break;

    const typeFlag = header[156];
    let size = readTarOctal(header, 124, 12);
    if (pax && pax.size !== undefined) size = Number.parseInt(pax.size, 10);
    const dataStart = offset;
    const dataEnd = dataStart + size;
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 0x78 /* 'x' PAX header */) {
      pax = parsePaxRecords(tar.subarray(dataStart, dataEnd));
      continue;
    }
    if (typeFlag === 0x67 /* 'g' global PAX header */) {
      continue;
    }
    if (typeFlag === 0x4c /* 'L' GNU long name */) {
      gnuLongName = readTarString(tar, dataStart, size);
      continue;
    }

    let name = gnuLongName ?? pax?.path;
    if (!name) {
      const base = readTarString(header, 0, 100);
      const prefix = readTarString(header, 345, 155);
      name = prefix ? `${prefix}/${base}` : base;
    }
    pax = null;
    gnuLongName = null;

    // Regular file only ('0' or '\0')
    if (typeFlag !== 0x30 && typeFlag !== 0x00) continue;

    // Strip GitHub's leading "<repo>-<sha>/" directory prefix
    const slash = name.indexOf('/');
    const relPath = slash >= 0 ? name.slice(slash + 1) : name;
    if (!relPath || relPath.startsWith('/') || relPath.split('/').includes('..')) continue;

    if (predicate(relPath)) {
      entries.push({ path: relPath, bytes: Buffer.from(tar.subarray(dataStart, dataEnd)) });
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

function buildFilter(suite) {
  const includes = (suite.include ?? []).map(p => new RegExp(p));
  const excludes = (suite.exclude ?? []).map(p => new RegExp(p));
  return relPath => includes.some(r => r.test(relPath)) && !excludes.some(r => r.test(relPath));
}

async function fetchBuffer(url) {
  const headers = { 'user-agent': 'pulsec-benchmark-fetcher' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.includes('github.com')) {
    headers.authorization = `Bearer ${token}`;
  }
  const maxAttempts = 5;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(url, { redirect: 'follow', headers, signal: AbortSignal.timeout(120_000) });
    if (response.ok) {
      return Buffer.from(await response.arrayBuffer());
    }
    lastStatus = response.status;
    if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
      const retryAfterSec = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
      const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 30_000)
        : Math.min(2000 * (2 ** (attempt - 1)), 20_000);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }
    break;
  }
  assert.ok(false, `HTTP ${lastStatus} fetching ${url}`);
}

function readCachedSuite(suiteDir, suite) {
  const metaPath = join(suiteDir, '.suite-meta.json');
  if (!existsSync(metaPath)) return null;
  let meta;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
  if (
    meta.revision !== suite.revision ||
    meta.corpusSha256 !== suite.corpusSha256 ||
    meta.fileCount !== suite.fileCount ||
    !Array.isArray(meta.files)
  ) {
    return null;
  }
  const entries = [];
  for (const relPath of meta.files) {
    const full = join(suiteDir, 'files', relPath);
    if (!existsSync(full)) return null;
    entries.push({ path: relPath, bytes: readFileSync(full) });
  }
  const digest = computeCorpusDigest(entries);
  if (digest.corpusSha256 !== suite.corpusSha256) return null;
  return entries;
}

function writeCachedSuite(suiteDir, suite, entries, digest) {
  rmSync(suiteDir, { recursive: true, force: true });
  const filesRoot = join(suiteDir, 'files');
  for (const entry of entries) {
    const dest = join(filesRoot, entry.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.bytes);
  }
  writeFileSync(
    join(suiteDir, '.suite-meta.json'),
    JSON.stringify({
      id: suite.id,
      revision: suite.revision,
      fileCount: digest.fileCount,
      totalBytes: digest.totalBytes,
      corpusSha256: digest.corpusSha256,
      files: entries.map(e => e.path),
    }, null, 2) + '\n',
  );
}

export async function ensureRealworldCorpus({
  manifestPath = DEFAULT_MANIFEST,
  cacheDir = DEFAULT_CACHE_DIR,
  suiteIds = null,
  updateHashes = false,
  log = console.error,
} = {}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const selected = suiteIds && suiteIds.length > 0
    ? manifest.suites.filter(s => suiteIds.includes(s.id))
    : manifest.suites;
  assert.ok(selected.length > 0, `No suites matched: ${suiteIds?.join(', ')}`);

  const loaded = new Map();
  let manifestDirty = false;

  for (const suite of selected) {
    const suiteDir = join(cacheDir, suite.id);
    if (!updateHashes && suite.corpusSha256) {
      const cached = readCachedSuite(suiteDir, suite);
      if (cached) {
        loaded.set(suite.id, { suite, entries: cached });
        continue;
      }
    }

    let entries;
    if (suite.kind === 'raw') {
      const url = `https://raw.githubusercontent.com/${suite.repository}/${suite.revision}/${suite.path}`;
      log(`[fetch] ${suite.id}: ${url}`);
      const bytes = await fetchBuffer(url);
      entries = [{ path: suite.path, bytes }];
    } else if (suite.kind === 'tarball') {
      const url = `https://codeload.github.com/${suite.repository}/tar.gz/${suite.revision}`;
      log(`[fetch] ${suite.id}: ${url}`);
      const gz = await fetchBuffer(url);
      entries = extractTarGzEntries(gz, buildFilter(suite));
    } else if (suite.kind === 'npm') {
      const pkg = suite.package;
      const base = pkg.includes('/') ? pkg.split('/').pop() : pkg;
      const url = `https://registry.npmjs.org/${pkg}/-/${base}-${suite.revision}.tgz`;
      log(`[fetch] ${suite.id}: ${url}`);
      const gz = await fetchBuffer(url);
      entries = extractTarGzEntries(gz, buildFilter(suite));
    } else {
      throw new Error(`Unsupported suite kind: ${suite.kind}`);
    }

    const digest = computeCorpusDigest(entries);
    assert.ok(digest.fileCount > 0, `${suite.id}: matched 0 files`);

    if (updateHashes) {
      suite.fileCount = digest.fileCount;
      suite.totalBytes = digest.totalBytes;
      suite.corpusSha256 = digest.corpusSha256;
      manifestDirty = true;
      log(`[pin]   ${suite.id}: ${digest.fileCount} files, ${(digest.totalBytes / 1024).toFixed(1)} KB, sha256=${digest.corpusSha256.slice(0, 12)}...`);
    } else {
      assert.equal(digest.fileCount, suite.fileCount, `${suite.id}: fileCount mismatch`);
      assert.equal(digest.totalBytes, suite.totalBytes, `${suite.id}: totalBytes mismatch`);
      assert.equal(digest.corpusSha256, suite.corpusSha256, `${suite.id}: corpusSha256 mismatch`);
    }

    writeCachedSuite(suiteDir, suite, entries, digest);
    loaded.set(suite.id, { suite, entries });
  }

  if (manifestDirty) {
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  return loaded;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      manifest: { type: 'string' },
      'cache-dir': { type: 'string' },
      suite: { type: 'string', multiple: true },
      'update-hashes': { type: 'boolean' },
    },
  });
  await ensureRealworldCorpus({
    manifestPath: values.manifest ? resolve(values.manifest) : DEFAULT_MANIFEST,
    cacheDir: values['cache-dir'] ? resolve(values['cache-dir']) : DEFAULT_CACHE_DIR,
    suiteIds: values.suite ?? null,
    updateHashes: Boolean(values['update-hashes']),
  });
}
