import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { computeCorpusDigest, extractTarGzEntries } from '../scripts/fetch-realworld-benchmarks.mjs';

function makeTarHeader(name, size, typeFlag = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function makeTarEntry(name, content, typeFlag = '0') {
  const body = Buffer.from(content);
  const padLen = (512 - (body.length % 512)) % 512;
  return Buffer.concat([makeTarHeader(name, body.length, typeFlag), body, Buffer.alloc(padLen, 0)]);
}

test('extractTarGzEntries filters regular files, strips top-level prefix, and rejects traversal', () => {
  const tar = Buffer.concat([
    makeTarEntry('repo-sha/packages/a/src/b.ts', 'export const b = 2;\n'),
    makeTarEntry('repo-sha/packages/a/src/a.ts', 'export const a = 1;\n'),
    makeTarEntry('repo-sha/packages/a/src/a.test.ts', 'test();\n'),
    makeTarEntry('repo-sha/packages/a/src/link.ts', '', '2'),
    makeTarEntry('repo-sha/../escape.ts', 'evil\n'),
    Buffer.alloc(1024, 0),
  ]);
  const gz = gzipSync(tar);
  const entries = extractTarGzEntries(gz, p => p.endsWith('.ts') && !p.endsWith('.test.ts'));
  assert.deepEqual(entries.map(e => e.path), ['packages/a/src/a.ts', 'packages/a/src/b.ts']);
  assert.equal(entries[0].bytes.toString('utf8'), 'export const a = 1;\n');
});

test('computeCorpusDigest is order-independent and sensitive to path and content', () => {
  const a = { path: 'a.ts', bytes: Buffer.from('export const a = 1;\n') };
  const b = { path: 'b.ts', bytes: Buffer.from('export const b = 2;\n') };
  const d1 = computeCorpusDigest([a, b]);
  const d2 = computeCorpusDigest([b, a]);
  assert.deepEqual(d1, d2);
  assert.equal(d1.fileCount, 2);
  assert.equal(d1.totalBytes, a.bytes.length + b.bytes.length);

  const d3 = computeCorpusDigest([a, { path: 'b.ts', bytes: Buffer.from('export const b = 3;\n') }]);
  assert.notEqual(d1.corpusSha256, d3.corpusSha256);
});
