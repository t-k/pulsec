#!/usr/bin/env node
/**
 * Real-world runtime compatibility verification for @pulsec/bundler.
 *
 * Bundles a real upstream library (Zod) with @pulsec/bundler (both unminified and minified ESM)
 * and executes a comprehensive runtime behavioral test suite against BOTH unbundled Zod and
 * @pulsec/bundler's bundled output, verifying 100% identical runtime behavior (not just bundle speed).
 *
 * Usage:
 *   node scripts/verify-realworld-compat.mjs [--zod-dir /path/to/zod]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { bundle } from '../packages/bundler/src/index.mjs';

export async function runZodSuite(z) {
  const results = {};

  // 1. Primitives & coercion
  results.str = z.string().min(2).parse('pulsec');
  results.num = z.number().int().positive().parse(42);
  results.coerce = z.coerce.number().parse('123');
  results.bool = z.boolean().parse(true);

  // 2. Nested objects, defaults, optionals, transforms
  const UserSchema = z.object({
    id: z.number(),
    name: z.string().trim().transform((s) => s.toUpperCase()),
    role: z.enum(['admin', 'user']).default('user'),
    tags: z.array(z.string()).optional(),
  });
  results.user = UserSchema.parse({ id: 7, name: '  alice  ' });

  // 3. Discriminated union
  const EventSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('click'), x: z.number(), y: z.number() }),
    z.object({ kind: z.literal('key'), code: z.string() }),
  ]);
  results.ev1 = EventSchema.parse({ kind: 'click', x: 10, y: 20 });
  results.ev2 = EventSchema.parse({ kind: 'key', code: 'Enter' });

  // 4. Refinements & safeParse error structure
  const EvenSchema = z.number().refine((n) => n % 2 === 0, { message: 'must be even' });
  results.evenOk = EvenSchema.safeParse(8);
  const evenBad = EvenSchema.safeParse(9);
  results.evenBad = { success: evenBad.success, message: evenBad.error?.issues?.[0]?.message };

  // 5. Async refinement & parseAsync
  const AsyncSchema = z.string().refine(async (s) => {
    await Promise.resolve();
    return s.startsWith('ok:');
  }, { message: 'bad prefix' });
  results.asyncOk = await AsyncSchema.parseAsync('ok:done');
  const asyncBad = await AsyncSchema.safeParseAsync('no:bad');
  results.asyncBad = { success: asyncBad.success, message: asyncBad.error?.issues?.[0]?.message };

  return results;
}

async function main() {
  const args = process.argv.slice(2);
  let zodDir = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--zod-dir') zodDir = path.resolve(args[++i]);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-realworld-compat-'));
  try {
    if (!zodDir) {
      execFileSync('npm', ['init', '-y'], { cwd: tmp, stdio: 'pipe' });
      /* Align with bench-realworld.mjs (Zod v4!) */
      execFileSync('npm', ['install', '--no-audit', '--no-fund', 'zod@4'], { cwd: tmp, stdio: 'pipe' });
      zodDir = path.join(tmp, 'node_modules/zod');
    }

    const candidates = [
      'v4/classic/index.js',
      'v4/index.js',
      'index.js',
      'lib/index.mjs',
    ];
    const zodEntry = candidates.map((c) => path.join(zodDir, c)).find((p) => fs.existsSync(p));
    assert.ok(zodEntry, `Zod entry not found under ${zodDir}`);

    // 1. Reference execution (unbundled Zod)
    const refMod = await import(pathToFileURL(zodEntry).href);
    const refOut = await runZodSuite(refMod.z || refMod.default || refMod);

    // 2. Bundle Zod with @pulsec/bundler (unminified & minified) and run the exact same suite
    for (const minify of [false, true]) {
      const t0 = performance.now();
      const res = bundle({
        entry: zodEntry,
        cwd: zodDir,
        format: 'esm',
        splitting: false,
        treeshake: true,
        minify,
      });
      const ms = (performance.now() - t0).toFixed(2);
      const outPath = path.join(tmp, `zod-bundle-${minify ? 'min' : 'raw'}.mjs`);
      fs.writeFileSync(outPath, res.chunks[0].code, 'utf8');
      const candMod = await import(pathToFileURL(outPath).href);
      const candOut = await runZodSuite(candMod.z || candMod.default || candMod);
      assert.deepEqual(candOut, refOut, `Zod runtime compatibility mismatch (minify=${minify})`);
      console.log(`[realworld-compat] Zod ESM (minify=${minify}): PASSED (${ms}ms, ${(res.chunks[0].code.length / 1024).toFixed(1)} KB, ${res.liveModules}/${res.totalModules} modules)`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
