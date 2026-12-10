import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const rows = readFileSync(new URL('verification/pict/compiler-fast-strip-utf8.tsv', root), 'utf8')
  .trimEnd().split(/\r?\n/).slice(1);
const encoding = { 2: 'c280', 3: 'e38080', 4: 'f0908080' };
const whitespace = { 2: 'c2a0', 3: 'e28082', 4: '20efbbbf' };
const endings = { LF: '\n', CR: '\r', CRLF: '\r\n' };

for (const scalar of [true, false]) {
  test(`fast-strip validates UTF-8 in erased annotations (${scalar ? 'scalar' : 'default scans'})`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'pulsec-fast-strip-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const probe = join(dir, process.platform === 'win32' ? 'probe.exe' : 'probe');
    const built = spawnSync(process.env.CC || (process.platform === 'win32' ? 'clang' : 'cc'), [
      '-std=c11', '-O2', ...(scalar ? ['-DTMT_SCALAR_SCANS'] : []),
      '-I', 'native/compiler', '-I', 'native/runtime',
      'test/fixtures/fast-strip-probe.c', 'native/compiler/fast-strip.c', '-o', probe,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(built.status, 0, built.error?.message ?? built.stderr);

    function strip(source) {
      const run = spawnSync(probe, [source.toString('hex')], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.error?.message ?? run.stderr);
      return run.stdout.trim();
    }

    const prefix = Buffer.from('\nexport const a');
    assert.equal(strip(Buffer.concat([prefix, Buffer.from('3a2f2fe30a78', 'hex')])), 'declined', 'reported input');

    for (const row of rows) {
      const [width, bytes, line, offset] = row.split('\t');
      const symbol = Buffer.from(encoding[width], 'hex');
      const count = { Valid: symbol.length, BadSecond: 1, BadThird: 2, BadFourth: 3 }[bytes];
      const comment = Buffer.from('://'.padEnd(Number(offset), 'a'));
      const suffix = Buffer.from(' = 1;\n');
      const tail = Buffer.from(endings[line] + 'xxx');
      const source = Buffer.concat([prefix, comment, symbol.subarray(0, count), tail, suffix]);
      const expected = bytes === 'Valid'
        ? Buffer.concat([prefix, Buffer.alloc(comment.length, 0x20), Buffer.from(whitespace[width], 'hex'),
          Buffer.from(endings[line] + '   '), suffix]).toString('hex')
        : 'declined';
      assert.equal(strip(source), expected, row);
    }

    for (const malformed of ['c080', 'e09f80', 'eda080', 'f08f8080', 'f4908080', 'f5808080', '80']) {
      const source = Buffer.concat([prefix, Buffer.from(':/*'), Buffer.from(malformed, 'hex'), Buffer.from('*/ number = (1);\n')]);
      assert.equal(strip(source), 'declined', malformed);
    }

    // TSX with a lowering buffer: unmapped small files drop erased spans instead of blanking them,
    // and mapped files record runs. Both decline malformed UTF-8 and keep valid scalars working.
    function stripTsx(mode, source) {
      const run = spawnSync(probe, [mode, source.toString('hex')], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.error?.message ?? run.stderr);
      return run.stdout.trim();
    }
    const jsx = Buffer.from('xxx = 1;\nexport const el = <div/>;\n');
    for (const [label, bytes] of [['truncated', 'e3'], ['bad continuation', 'e341'], ['lone continuation', '80']]) {
      const source = Buffer.concat([Buffer.from('export const a://'), Buffer.from(bytes, 'hex'), Buffer.from('\n'), jsx]);
      assert.equal(stripTsx('tsx', source), 'declined', `tsx ${label}`);
      assert.equal(stripTsx('tsx-map', source), 'declined', `tsx-map ${label}`);
    }
    const validTsx = Buffer.concat([Buffer.from('export const a://'), Buffer.from('e38080', 'hex'), Buffer.from('\n'), jsx]);
    assert.equal(Buffer.from(stripTsx('tsx', validTsx), 'hex').toString(),
      'import { jsx as _jsx } from "react/jsx-runtime";\nexport const a\n = 1;\nexport const el =  _jsx("div", {});\n');

    // A string literal type leaves exactly one ASCII byte between the scalar and the span end.
    for (const width of [2, 3, 4]) {
      const source = Buffer.concat([prefix, Buffer.from(': "'), Buffer.from(encoding[width], 'hex'), Buffer.from('" = 1;\n')]);
      const expected = Buffer.concat([Buffer.from('\nexport const a   '), Buffer.from(whitespace[width], 'hex'), Buffer.from('  = 1;\n')]);
      assert.equal(strip(source), expected.toString('hex'), `string literal type width ${width}`);
    }

    // [bytes, size, width]: each scalar class at its first and last lead and continuation, the
    // tightest second-byte ranges of E0/ED/F0/F4, and every scalar ending exactly at or one byte
    // past the size limit (bytes past the limit are readable continuations).
    for (const [hex, size, width] of [
      ['7f', 1, 1], ['80', 1, 0], ['c180', 2, 0], ['c280', 2, 2], ['c280', 1, 0], ['c27f', 2, 0],
      ['c2bf', 2, 2], ['c2c0', 2, 0], ['df80', 2, 2], ['dfbf', 2, 2], ['e0a080', 3, 3], ['e09fbf', 3, 0],
      ['e38080', 3, 3], ['e38080', 2, 0], ['e3bfbf', 3, 3], ['ed9fbf', 3, 3], ['eda080', 3, 0],
      ['efbfbf', 3, 3], ['f0908080', 4, 4], ['f0908080', 3, 0], ['f0bfbfbf', 4, 4], ['f08fbfbf', 4, 0],
      ['f4808080', 4, 4], ['f48fbfbf', 4, 4], ['f4908080', 4, 0], ['f5808080', 4, 0],
    ]) {
      const run = spawnSync(probe, ['utf8', hex, String(size)], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.error?.message ?? run.stderr);
      assert.equal(Number(run.stdout.trim()), width, `${hex} size ${size}`);
    }

    const speculative = Buffer.concat([prefix, Buffer.from('3a2f2fe30a78', 'hex'), Buffer.from(' = (1);\n')]);
    assert.equal(strip(speculative), 'declined', 'failed annotation before parenthesized expression');
  });
}
