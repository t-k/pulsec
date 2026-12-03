import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, verifyErasure } from '../src/compiler.mjs';

test('F*/Pulse translation validator certifies erased export const declarations', () => {
  const cases = [
    'export const x: number = 1;\n',
    'export const a: number = 1;\nexport const flag: boolean = true;\n',
    'export const id = (n: number): number => n;\n',
    '/* header */\nexport const v: number = 42;\n// trailing comment\n',
  ];

  for (const src of cases) {
    const plain = compile(src, { file: 'mod.mts' });
    assert.equal(plain.certification, undefined);

    const certified = compile(src, { file: 'mod.mts', certify: true });
    assert.equal(certified.backend, 'pulse');
    assert.equal(certified.code, plain.code);
    assert.equal(certified.certification, 'certified');
    assert.equal(verifyErasure(src, certified.code), 'certified');

    // Uint8Array / Buffer inputs must produce the same certification result.
    const asBuf = compile(Buffer.from(src), { file: 'mod.ts', certify: true });
    assert.equal(asBuf.certification, 'certified');
  }
});

test('F*/Pulse translation validator rejects mutated candidates (validator mutation testing)', () => {
  const src = 'export const a: number = 1;\nexport const f = (x: number): number => x;\n';
  const compiled = compile(src, { file: 'mod.mts', certify: true });
  assert.equal(compiled.certification, 'certified');
  const good = compiled.code;
  assert.equal(verifyErasure(src, good), 'certified');

  // 1. Numeric literal 1 -> 2 (still valid JS in V8, must be rejected by F*/Pulse validator).
  const mutatedLiteral = good.replace('= 1;', '= 2;');
  assert.notEqual(mutatedLiteral, good);
  assert.equal(verifyErasure(src, mutatedLiteral), 'rejected');

  // 2. Missed erasure (unmodified source passed as candidate).
  assert.equal(verifyErasure(src, src), 'rejected');

  // 3. Runtime identifier blanked out.
  const blankedId = good.replace('const a', 'const  ');
  assert.equal(verifyErasure(src, blankedId), 'rejected');

  // 4. Broken newline (LF replaced with space).
  const brokenNewline = good.replace('\n', ' ');
  assert.equal(verifyErasure(src, brokenNewline), 'rejected');

  // 5. Valid JS appended to the tail.
  assert.equal(verifyErasure(src, good + ';0'), 'rejected');

  // 6. Truncated output.
  assert.equal(verifyErasure(src, good.slice(0, -1)), 'rejected');

  // 7. Output exceeding 1 MiB for a certified-subset input.
  assert.equal(verifyErasure(src, good + ' '.repeat(1048576)), 'rejected');
});

test('F*/Pulse translation validator distinguishes unsupported inputs from rejected outputs', () => {
  // Empty input
  assert.equal(verifyErasure('', ''), 'unsupported');

  // Non-ASCII input
  const nonAscii = 'export const msg: string = "こんにちは";\n';
  const rNonAscii = compile(nonAscii, { file: 'mod.mts', certify: true });
  assert.equal(rNonAscii.certification, 'unsupported');

  // Syntax outside the initial certified subset (enum)
  const enumSrc = 'export enum E { A = 1, B = 2 }\n';
  const rEnum = compile(enumSrc, { file: 'mod.ts', certify: true });
  assert.equal(rEnum.certification, 'unsupported');

  // Input exceeding 1 MiB tape.size proof bound
  const huge = 'export const x: number = 1;\n'.repeat(40000);
  assert.ok(Buffer.byteLength(huge) > 1048576);
  assert.equal(verifyErasure(huge, huge), 'unsupported');

  // Post-erasure transforms (CJS / .cts / downlevel target) are explicitly unsupported
  const src = 'export const x: number = 1;\n';
  assert.equal(compile(src, { file: 'mod.ts', module: 'cjs', certify: true }).certification, 'unsupported');
  assert.equal(compile(src, { file: 'mod.cts', certify: true }).certification, 'unsupported');
  assert.equal(compile(src, { file: 'mod.ts', target: 'es2020', certify: true }).certification, 'unsupported');

  // Exact 1 MiB boundary with sliced Buffer (non-zero byteOffset) and CRLF
  const crlf = 'export const x: number = 1;\r\n';
  const crlfOut = crlf.replace(': number', '        ');
  const pad = ' '.repeat(1048576 - crlf.length);
  const slicedSrc = Buffer.from('XX' + crlf + pad + 'YY').subarray(2, -2);
  const slicedOut = Buffer.from('AA' + crlfOut + pad + 'BB').subarray(2, -2);
  assert.equal(verifyErasure(slicedSrc, slicedOut), 'certified');
  assert.equal(verifyErasure(crlf, crlfOut.replace('\r', ' ')), 'rejected');
  assert.equal(verifyErasure(crlf + 'export enum E { A }', ''), 'unsupported');
});
