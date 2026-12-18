'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { serialize, deserialize } = require('node:v8');

let environment;
function cacheKey(input, options) {
  if (!environment) {
    let ts = null;
    try { ts = require('./ts-loader.cjs').getTypeScriptVersion(); } catch {}
    environment = [1, require('../package.json').version, process.version, process.platform, process.arch, ts];
  }
  const hash = createHash('sha256');
  // Keep the original code units, including unpaired surrogates.
  const kind = typeof input === 'string' ? 'string' : Buffer.isBuffer(input) ? 'buffer' : 'bytes';
  hash.update(serialize([environment, kind, options]));
  return hash.update(input, 'utf16le').digest('hex');
}

function checksum(key, data) {
  return createHash('sha256').update(key).update(data).digest();
}

exports.cachedCompile = function (input, options, compile) {
  const { cacheDir } = options;
  // Read public compile settings in a fixed order, including class accessors.
  const opts = {};
  for (const key of ['file', 'mode', 'target', 'module', 'jsx', 'sourceMap', 'experimentalDecorators',
    'emitDecoratorMetadata', 'useDefineForClassFields', 'certify', 'certification', 'fallback', 'details']) {
    const value = options[key];
    if (value !== undefined) opts[key] = value;
  }
  if (typeof cacheDir !== 'string' || !cacheDir) throw new TypeError('cacheDir must be a non-empty string');
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) return compile(input, opts);
  if (typeof input !== 'string') input = Buffer.isBuffer(input) ? Buffer.from(input) : new Uint8Array(input);
  let key;
  try { key = cacheKey(input, opts); } catch { return compile(input, opts); }
  const file = path.join(cacheDir, key + '.bin');
  try {
    const bytes = fs.readFileSync(file);
    const payload = bytes.subarray(32);
    if (bytes.subarray(0, 32).equals(checksum(key, payload))) {
      const result = deserialize(payload);
      if (result.details) result.details.cache = 'hit';
      return result;
    }
  } catch { /* An absent or incomplete cache entry is a miss. */ }
  const result = compile(input, opts);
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
