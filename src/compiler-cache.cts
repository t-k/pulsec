'use strict';

import type { CompileOptions, CompileResult } from '../index.js';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const { createHash, randomUUID } = require('node:crypto') as typeof import('node:crypto');
const { serialize, deserialize } = require('node:v8') as typeof import('node:v8');

type CacheEnvironment = [number, string, string, NodeJS.Platform, string, string | null];
type CacheOptions = Record<string, unknown>;
type CacheableResult = CompileResult & { details?: Record<string, unknown> };

let environment: CacheEnvironment | undefined;
function cacheKey(input: string | Uint8Array, options: CacheOptions): string {
  if (!environment) {
    let ts: string | null = null;
    try {
      ts = (require('./ts-loader.cjs') as { getTypeScriptVersion: () => string | null }).getTypeScriptVersion();
    } catch {}
    const pkg = require('../package.json') as { version: string };
    environment = [1, pkg.version, process.version, process.platform, process.arch, ts];
  }
  const hash = createHash('sha256');
  // Keep the original code units, including unpaired surrogates.
  const kind = typeof input === 'string' ? 'string' : Buffer.isBuffer(input) ? 'buffer' : 'bytes';
  hash.update(serialize([environment, kind, options]));
  return (hash as { update: (data: string | Uint8Array, encoding: BufferEncoding) => typeof hash }).update(input, 'utf16le').digest('hex');
}

function checksum(key: string, data: Uint8Array): Buffer {
  return createHash('sha256').update(key).update(data).digest();
}

exports.cachedCompile = function (
  input: string | Uint8Array,
  options: CompileOptions & { cacheDir?: string } & Record<string, unknown>,
  compile: (source: string | Uint8Array, opts: CompileOptions) => CacheableResult,
): CacheableResult {
  const { cacheDir } = options;
  // Read public compile settings in a fixed order, including class accessors.
  const opts: CacheOptions = {};
  for (const key of ['file', 'mode', 'target', 'module', 'jsx', 'sourceMap', 'experimentalDecorators',
    'emitDecoratorMetadata', 'useDefineForClassFields', 'verbatimModuleSyntax', 'certify', 'certification', 'fallback', 'details']) {
    const value = options[key];
    if (value !== undefined) opts[key] = value;
  }
  if (typeof cacheDir !== 'string' || !cacheDir) throw new TypeError('cacheDir must be a non-empty string');
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) return compile(input, opts as CompileOptions);
  if (typeof input !== 'string') input = Buffer.isBuffer(input) ? Buffer.from(input) : new Uint8Array(input);
  let key: string;
  try { key = cacheKey(input, opts); } catch { return compile(input, opts as CompileOptions); }
  const file = path.join(cacheDir, key + '.bin');
  try {
    const bytes = fs.readFileSync(file);
    const payload = bytes.subarray(32);
    if (bytes.subarray(0, 32).equals(checksum(key, payload))) {
      const result = deserialize(payload) as CacheableResult;
      if (result.details) result.details.cache = 'hit';
      return result;
    }
  } catch { /* An absent or incomplete cache entry is a miss. */ }
  const result = compile(input, opts as CompileOptions);
  if (result.code !== null && result.diagnostics.length === 0) {
    const tmp = file + '.' + randomUUID();
    try {
      const payload = serialize(result);
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, Buffer.concat([checksum(key, payload), payload]), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
  if (result.details) result.details.cache = 'miss';
  return result;
};
