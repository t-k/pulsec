import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, verifyErasure } from '../dist/compiler.mjs';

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

  // Aliased / partially-overlapping source and output Buffers must match independent copies
  const plainBuf = Buffer.from('export const y = 1;\n');
  assert.equal(verifyErasure(plainBuf, plainBuf), 'certified');
  const typedBuf = Buffer.from('export const y: number = 1;\n');
  assert.equal(verifyErasure(typedBuf, typedBuf), 'rejected');
  const sharedArr = Buffer.from('XXexport const y = 1;\nexport const y = 1;\nYY');
  const sliceA = sharedArr.subarray(2, 22);
  const sliceB = sharedArr.subarray(22, 42);
  const overlapB = sharedArr.subarray(10, 30);
  assert.equal(verifyErasure(sliceA, sliceB), 'certified');
  assert.equal(verifyErasure(sliceA, overlapB), verifyErasure(Buffer.from(sliceA), Buffer.from(overlapB)));
  assert.equal(verifyErasure(overlapB, sliceA), verifyErasure(Buffer.from(overlapB), Buffer.from(sliceA)));
});

test('SharedArrayBuffer inputs are safely snapshotted for certification and rejected directly by native certifyErasure', async () => {
  const src = 'export const answer: number = 42;\n';
  const srcBytes = Buffer.from(src);
  const sab = new SharedArrayBuffer(srcBytes.length + 4);
  const view = new Uint8Array(sab, 2, srcBytes.length);
  view.set(srcBytes);

  // High-level compile() and verifyErasure() snapshot SharedArrayBuffer views before native certification.
  const res = compile(view, { file: 'mod.mts', certify: true });
  assert.equal(res.backend, 'pulse');
  assert.equal(res.certification, 'certified');
  assert.equal(verifyErasure(view, res.code), 'certified');

  const outBytes = Buffer.from(res.code);
  const outSab = new SharedArrayBuffer(outBytes.length);
  const outView = new Uint8Array(outSab);
  outView.set(outBytes);
  assert.equal(verifyErasure(view, outView), 'certified');

  const sharedBuf = Buffer.from(sab, 2, srcBytes.length);
  const sharedRes = compile(sharedBuf, { file: 'mod.mts', certification: 'required' });
  assert.equal(sharedRes.certification, 'certified');
  assert.equal(sharedRes.code, res.code);

  // Direct native addon.certifyErasure must refuse SharedArrayBuffer-backed Buffers (defense-in-depth).
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const addon = req('../dist/compiler-addon.cjs').openModuleAddon();
  if (typeof addon?.certifyErasure === 'function') {
    const sharedOutBuf = Buffer.from(outSab);
    assert.equal(addon.certifyErasure(sharedBuf, outBytes), 'unsupported');
    assert.equal(addon.certifyErasure(srcBytes, sharedOutBuf), 'unsupported');
  }
});

test('Strict execution modes (fallback: none, certification: required) and optional details metadata', () => {
  const certSrc = 'export const x: number = 1;\n';

  // Default: details is omitted (zero overhead)
  const plain = compile(certSrc, { file: 'mod.mts' });
  assert.equal(plain.details, undefined);

  // details: true distinguishes native-fast-strip / native-pulse / native-javascript and validator
  const largeTs = Array.from({ length: 400 }, (_, i) => `export const n${i}: number = ${i};\n`).join('');
  const fastDetailed = compile(largeTs, { file: 'large.ts', details: true, certification: 'optional' });
  assert.equal(fastDetailed.backend, 'pulse');
  assert.equal(fastDetailed.certification, 'certified');
  assert.deepEqual(fastDetailed.details, {
    engine: 'native-fast-strip',
    validator: 'fstar-pulse',
    fallback: false,
    stripTypeScriptTypes: false,
  });

  const jsDetailed = compile(Buffer.from('export const x = 1;\n'), { file: 'a.mjs', details: true });
  assert.equal(jsDetailed.backend, 'javascript');
  assert.deepEqual(jsDetailed.details, {
    engine: 'native-javascript',
    validator: 'none',
    fallback: false,
    stripTypeScriptTypes: false,
  });

  // certification: 'required' succeeds on certified subset
  const reqOk = compile(certSrc, { file: 'mod.mts', certification: 'required', details: true });
  assert.equal(reqOk.certification, 'certified');
  assert.ok(typeof reqOk.code === 'string');
  assert.equal(reqOk.diagnostics.length, 0);
  assert.equal(reqOk.details.validator, 'fstar-pulse');
  assert.equal(reqOk.details.fallback, false);

  // certification: 'required' suppresses code & sourceMap on unsupported subset
  const reqFail = compile('export enum E { A = 1 }\n', {
    file: 'mod.ts',
    sourceMap: true,
    certification: 'required',
    details: true,
  });
  assert.equal(reqFail.certification, 'unsupported');
  assert.equal(reqFail.code, null);
  assert.equal(reqFail.sourceMap, null);
  assert.ok(reqFail.diagnostics.some(d => d.code === 'CERTIFICATION_REQUIRED'));
  assert.equal(reqFail.details.validator, 'fstar-pulse');

  // fallback: 'none' allows native paths
  const noFbOk = compile(certSrc, { file: 'mod.ts', fallback: 'none', details: true });
  assert.equal(noFbOk.backend, 'pulse');
  assert.ok(typeof noFbOk.code === 'string');
  assert.equal(noFbOk.diagnostics.length, 0);
  assert.equal(noFbOk.details.fallback, false);

  // fallback: 'none' rejects non-native fallback (e.g., async/await downlevel to es2015 uses typescript)
  const noFbFail = compile('export async function f() { await 1; }\n', {
    file: 'mod.ts',
    target: 'es2015',
    fallback: 'none',
    details: true,
  });
  assert.equal(noFbFail.code, null);
  assert.equal(noFbFail.sourceMap, null);
  assert.ok(noFbFail.diagnostics.some(d => d.code === 'FALLBACK_DISALLOWED'));
  assert.equal(noFbFail.details.fallback, true);

  // Invalid option values report INVALID_OPTION
  assert.equal(compile(certSrc, { fallback: 'strict' }).diagnostics[0].code, 'INVALID_OPTION');
  assert.equal(compile(certSrc, { certification: 'strict' }).diagnostics[0].code, 'INVALID_OPTION');
  assert.equal(compile(certSrc, { details: 'yes' }).diagnostics[0].code, 'INVALID_OPTION');

  // details.validator is 'none' when certification is skipped (e.g., .cts or empty input)
  const ctsSkipped = compile(certSrc, { file: 'mod.cts', certify: true, details: true });
  assert.equal(ctsSkipped.certification, 'unsupported');
  assert.equal(ctsSkipped.details.validator, 'none');

  const emptySkipped = compile('', { file: 'empty.ts', certification: 'optional', details: true });
  assert.equal(emptySkipped.certification, 'unsupported');
  assert.equal(emptySkipped.details.validator, 'none');

  // SIMD identifier boundary regression (24, 25, 39, 40, 41 chars at EOF in fast-strip)
  const padBody = Array.from({ length: 300 }, (_, i) => `export const p${i}: number = ${i};\n`).join('');
  const erasedPadBody = padBody.replaceAll(': number', '        ');
  for (const len of [24, 25, 39, 40, 41]) {
    const typeName = 'T' + 'a'.repeat(len - 1);
    const src = `${padBody}export const z = 1 as ${typeName}`;
    const r = compile(src, { file: 'eof.ts', details: true });
    assert.equal(r.backend, 'pulse');
    assert.equal(r.details.engine, 'native-fast-strip', `expected fast-strip for ${len}-char ident at EOF`);
    assert.equal(r.code, `${erasedPadBody}export const z = 1 ${' '.repeat(3 + len)}`);
  }
});

test('fallback: none prevents loading TypeScript on downlevel targets and explicit .mjs esm', async () => {
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, [
    '-e',
    `const { compile } = require('./dist/compiler.cjs');
     const r1 = compile('export async function f() { await 1; }\\n', { file: 'a.ts', target: 'es2015', fallback: 'none' });
     const r2 = compile('const x: number = 1;', { file: 'a.mjs', module: 'esm', fallback: 'none' });
     const tsLoaded = Object.keys(require.cache).some(k => k.includes('typescript'));
     console.log(JSON.stringify({ r1: [r1.code, r1.diagnostics[0]?.code], r2: [r2.code, r2.diagnostics[0]?.code], tsLoaded }));`,
  ], { cwd: process.cwd(), encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  assert.deepEqual(parsed.r1, [null, 'FALLBACK_DISALLOWED']);
  assert.deepEqual(parsed.r2, [null, 'FALLBACK_DISALLOWED']);
  assert.equal(parsed.tsLoaded, false);
});

test('fast-strip soundness regressions: CR line comments, interface mapped types, getters, and dot-keyword properties', () => {
  // 1. Non-ASCII // comment followed by standalone CR must NOT swallow the next runtime statement
  for (const eol of ['\r', '\n', '\r\n']) {
    const src = `type T = number // é${eol}globalThis.hit = 1;\n;\nexport const y = 1;\n`;
    for (const file of ['a.mts', 'a.tsx']) {
      const rStr = compile(src, { file });
      const rBuf = compile(Buffer.from(src), { file });
      assert.ok(rStr.code && rStr.code.includes('globalThis.hit = 1;'), `CR comment swallowed stmt (${file}, str)`);
      assert.ok(rBuf.code && rBuf.code.includes('globalThis.hit = 1;'), `CR comment swallowed stmt (${file}, buf)`);
    }
  }

  // 2. Invalid mapped type syntax inside interface or after leading `;` must be rejected (with and without sourceMap)
  const badMappedCases = [
    'interface I { a: string\n  [K in Keys]+?: number }\nexport const y = 1;\n',
    'type T = { ; [K in Keys]: number };\nexport const y = 1;\n',
    'type T = { ; +readonly [K in Keys]: number };\nexport const y = 1;\n',
  ];
  for (const badSrc of badMappedCases) {
    for (const sourceMap of [false, true]) {
      const r = compile(badSrc, { file: 'bad.mts', sourceMap });
      assert.equal(r.code, null, `invalid mapped type must fail (sourceMap=${sourceMap})`);
      assert.ok(r.diagnostics.length > 0);
    }
  }

  // 2b. 2-byte, 3-byte, and 4-byte UTF-8 chars in erased types produce byte-identical output with and without sourceMap
  const utf8Erased = 'type T = /*é漢😀*/ number;\nexport const y = 1;\n';
  assert.equal(
    compile(utf8Erased, { file: 'u.mts', sourceMap: false }).code,
    compile(utf8Erased, { file: 'u.mts', sourceMap: true }).code,
  );
  assert.equal(
    compile(Buffer.from(utf8Erased), { file: 'u.mts', sourceMap: false }).code,
    compile(Buffer.from(utf8Erased), { file: 'u.mts', sourceMap: true }).code,
  );

  // 3. Valid computed key after newline in interface succeeds on fast-strip
  const okInterface = 'interface I { a: string\n  [Symbol.iterator](): number }\nexport const y = 1;\n';
  const okI = compile(okInterface, { file: 'ok.mts', details: true });
  assert.equal(okI.backend, 'pulse');
  assert.equal(okI.details.engine, 'native-fast-strip');
  assert.ok(okI.code.includes('export const y = 1;'));

  // 4. String & keyword getter names, ASI `get\nif`, and `.in as T` property access
  const mixed = [
    'export const o = {',
    '  get "str"(): number { return 1; },',
    '  get with(): number { return 2; },',
    '};',
    'export function f(get: any, x: any, def: any) {',
    '  get',
    '  if (x && x) { return def.in as number; }',
    '  return 0;',
    '}',
  ].join('\n') + '\n';
  const rMix = compile(mixed, { file: 'mix.mts', details: true });
  assert.equal(rMix.backend, 'pulse');
  assert.equal(rMix.details.engine, 'native-fast-strip');
  assert.equal(rMix.diagnostics.length, 0);
});

test('F*/Pulse validator syntactic-context proof excludes non-annotation `: number` in object literals', () => {
  // Object literal `{ a: number }` must never have `: number` erased or certified as a type annotation.
  const objSrc = 'const a = 1;\nconst number = 2;\nexport const x = { a: number };\n';
  const objCompiled = compile(objSrc, { file: 'obj.mts', certify: true });
  assert.equal(objCompiled.diagnostics.length, 0);
  assert.match(objCompiled.code, /\{\s*a:\s*number\s*\}/);
  assert.equal(objCompiled.certification, 'unsupported');
  assert.equal(verifyErasure(objSrc, objSrc.replace(': number', '        ')), 'unsupported');

  const singleObj = 'export const x = { a: number };\n';
  assert.equal(verifyErasure(singleObj, singleObj.replace(': number', '        ')), 'unsupported');

  // Template literal containing a fake declaration must never be certified even if split at slice boundaries.
  const tplSrc = 'export const s = `\nexport const x: number = 1;\n`;\n';
  assert.equal(verifyErasure(tplSrc, tplSrc.replace(': number', '        ')), 'unsupported');

  // Newline before `=>` is a JS syntax error and must never be certified.
  const nlArrow = 'export const f = (x: number)\n=> x;\n';
  assert.equal(verifyErasure(nlArrow, nlArrow.replace(': number', '        ')), 'unsupported');

  // Plain comparison and unannotated arrow declarations remain certified under full RHS syntax proof.
  const cmpSrc = 'export const ok: boolean = a <= 10;\nexport const f = (x) => x < 5;\n';
  const cmpRes = compile(cmpSrc, { file: 'cmp.mts', certify: true });
  assert.equal(cmpRes.certification, 'certified');
  assert.equal(verifyErasure(cmpSrc, cmpRes.code), 'certified');

  // Comments between declaration tokens and annotations are still certified in genuine annotation positions.
  const commented = '/* lead */ export /* a */ const /* b */ f /* c */ : number = /* d */ (/* e */ x /* f */ : string /* g */) /* h */ : boolean /* i */ => x;\n';
  const cRes = compile(commented, { file: 'ctx.mts', certify: true });
  assert.equal(cRes.certification, 'certified');
  assert.equal(verifyErasure(commented, cRes.code), 'certified');
  assert.equal(verifyErasure(commented, commented), 'rejected');
});

test('certify boolean literal annotations at each supported position with horizontal whitespace', () => {
  for (const type of ['boolean', 'true', 'false']) {
    for (const ws of [' ', '', '\t']) {
      const annotation = ':' + ws + type;
      for (const src of [
        `export const v${annotation} = ${type === 'false' ? 'false' : 'true'};\n`,
        `export const f = (x${annotation}) => x;\n`,
        `export const g = (x${annotation})${annotation} => x;\r\n`,
      ]) {
        const expected = src.replaceAll(annotation, ' '.repeat(annotation.length));
        const res = compile(src, { file: 'check.mts', certification: 'required' });
        assert.equal(res.certification, 'certified', src);
        assert.equal(res.code, expected, src);
        assert.equal(verifyErasure(src, src), 'rejected', src);
        assert.equal(verifyErasure(src, expected.replace('const', 'CONST')), 'rejected', src);
      }
    }
  }
  for (const ty of ['tru', 'trux', 'trueX', 'falsey', 'falze', 'true | false']) {
    const src = `export const a: ${ty} = true;\n`;
    assert.equal(verifyErasure(src, src), 'unsupported', src);
  }
});
