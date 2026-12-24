import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundle } from '../dist/index.mjs';

/** The best of a few runs, which leaves out pauses of the machine. */
async function bestMs(count: number): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-linear-'));
  try {
    writeFileSync(join(dir, 'm.ts'), 'export const v = () => 1;\n');
    writeFileSync(join(dir, 'entry.ts'), `import { v } from './m';\nexport const all = [${"[v, { k: [v] }],\n".repeat(count / 2)}];\n`);
    const entry = join(dir, 'entry.ts');
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const { code } = await bundle({ entry });
      best = Math.min(best, performance.now() - start);
      if (i === 0) assert.equal(code.split('k: [v]').length - 1, count / 2);
    }
    return best;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('references to an import inside array literals bundle in linear time', async () => {
  await bestMs(1000);
  const small = await bestMs(2000);
  const large = await bestMs(16000);
  // Eight times the input: about 8 when linear, 64 when each reference scans the array it stands in.
  assert.ok(large / small < 24, `2000 references ${small.toFixed(2)}ms, 16000 references ${large.toFixed(2)}ms`);
});
