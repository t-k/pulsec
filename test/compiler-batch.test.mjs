import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, compileBatch } from '../src/compiler.mjs';

test('compileBatch matches single compile() in exact order across concurrency levels and input types', async () => {
  const entries = [];
  for (let i = 0; i < 40; i++) {
    const body = Array.from({ length: 60 }, (_, k) =>
      `export const v_${i}_${k}: number = ${i + k};\n`,
    ).join('');
    const isTsx = i % 5 === 0;
    const file = isTsx ? `mod_${i}.tsx` : `mod_${i}.ts`;
    const full = isTsx
      ? `${body}export const Comp_${i} = (props: { label: string }) => <span>{props.label}</span>;\n`
      : body;
    entries.push({
      file,
      source: i % 2 === 0 ? Buffer.from(full) : full,
    });
  }

  const expected = entries.map(e => compile(e.source, { file: e.file }));

  for (const concurrency of [1, 2, 4]) {
    const actual = await compileBatch(entries, { concurrency });
    assert.equal(actual.length, expected.length);
    for (let i = 0; i < expected.length; i++) {
      assert.equal(actual[i].backend, expected[i].backend, `backend mismatch at ${i} (c=${concurrency})`);
      assert.equal(actual[i].code, expected[i].code, `code mismatch at ${i} (c=${concurrency})`);
      assert.deepEqual(actual[i].diagnostics, expected[i].diagnostics);
    }
  }
});

test('compileBatch snapshots mutable Buffer and SharedArrayBuffer inputs and supports strict options', async () => {
  const base = Array.from({ length: 300 }, (_, i) => `export const x${i}: number = ${i};\n`).join('');
  const buf0 = Buffer.from(base);
  const sab = new SharedArrayBuffer(buf0.length);
  const sabView = new Uint8Array(sab);
  sabView.set(buf0);

  const entries = Array.from({ length: 12 }, (_, i) => ({
    file: `f${i}.mts`,
    source: i === 0 ? buf0 : i === 1 ? sabView : Buffer.from(base),
  }));

  const expectedCode = compile(base, { file: 'f0.mts' }).code;
  const promise = compileBatch(entries, { concurrency: 4, certification: 'required', details: true });
  // Mutate caller buffers immediately after invoking compileBatch (must not affect snapshotted outputs).
  buf0.fill(0x20);
  sabView.fill(0x20);

  const results = await promise;
  assert.equal(results.length, entries.length);
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].code, expectedCode);
    assert.equal(results[i].certification, 'certified');
    assert.equal(results[i].details.validator, 'fstar-pulse');
  }
});

test('compileBatch handles empty batches and validates bad arguments', async () => {
  assert.deepEqual(await compileBatch([]), []);
  await assert.rejects(() => compileBatch('not-an-array'), TypeError);
  await assert.rejects(() => compileBatch([{ source: 123 }]), TypeError);
  await assert.rejects(() => compileBatch([{ source: 'export const x = 1;' }], { concurrency: 0 }), TypeError);
});

test('compileBatch handles empty Buffers mixed with >64KiB strings and recovers cleanly from DataCloneError', async () => {
  const bigStr = Array.from({ length: 2600 }, (_, i) => `export const k${i}: number = ${i};\n`).join('');
  assert.ok(bigStr.length > 65536);
  const mixed = [
    { file: 'big.ts', source: bigStr },
    { file: 'empty_buf.ts', source: Buffer.alloc(0) },
    { file: 'empty_u8.ts', source: new Uint8Array(0) },
  ];

  const seq = await compileBatch(mixed, { concurrency: 1 });
  const par = await compileBatch(mixed, { concurrency: 2 });
  assert.equal(par.length, seq.length);
  for (let i = 0; i < seq.length; i++) {
    assert.equal(par[i].code, seq[i].code);
    assert.equal(par[i].backend, seq[i].backend);
  }

  // Trigger DataCloneError in postMessage with an unclonable function in options,
  // then verify the worker pool recovers and serves the next batch cleanly.
  await assert.rejects(
    () => compileBatch(mixed, { concurrency: 2, unclonable: () => {} }),
    err => err && err.name === 'DataCloneError',
  );
  const after = await compileBatch(mixed, { concurrency: 2 });
  assert.equal(after[0].code, seq[0].code);
  assert.equal(after[1].code, seq[1].code);
});
