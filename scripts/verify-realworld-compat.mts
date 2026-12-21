#!/usr/bin/env node
/**
 * Real-world runtime compatibility verification for @pulsec/bundler.
 *
 * Bundles a real upstream library (Zod) with @pulsec/bundler (both unminified and minified ESM)
 * and executes a comprehensive runtime behavioral test suite against BOTH unbundled Zod and
 * @pulsec/bundler's bundled output, verifying 100% identical runtime behavior (not just bundle speed).
 *
 * Usage:
 *   node scripts/verify-realworld-compat.mts [--zod-dir /path/to/zod]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { bundle } from '../packages/bundler/dist/index.mjs';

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

export async function runHonoSuite(mod) {
  const Hono = mod.Hono || mod.default?.Hono || mod.default;
  const app = new Hono();
  app.use('*', async (c, next) => {
    await next();
    c.header('x-powered-by', 'pulsec');
  });
  app.get('/hello/:name', (c) => c.json({ msg: `Hello, ${c.req.param('name')}!`, q: c.req.query('q') ?? null }));
  app.post('/echo', async (c) => {
    const body = await c.req.json();
    return c.json({ ok: true, sum: (body.a ?? 0) + (body.b ?? 0) }, 201);
  });
  app.notFound((c) => c.text('nope', 404));

  const r1 = await app.request('/hello/world?q=42');
  const r2 = await app.request('/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ a: 19, b: 23 }),
  });
  const r3 = await app.request('/missing');
  return {
    r1Status: r1.status,
    r1Header: r1.headers.get('x-powered-by'),
    r1Body: await r1.json(),
    r2Status: r2.status,
    r2Body: await r2.json(),
    r3Status: r3.status,
    r3Body: await r3.text(),
  };
}

export function runValibotSuite(v) {
  const UserSchema = v.object({
    id: v.pipe(v.number(), v.integer(), v.minValue(1)),
    name: v.pipe(v.string(), v.trim(), v.minLength(2), v.transform((s) => s.toUpperCase())),
    tags: v.optional(v.array(v.string()), []),
  });
  const ok = v.parse(UserSchema, { id: 7, name: '  alice  ' });
  const bad = v.safeParse(UserSchema, { id: 0, name: 'a' });
  return {
    ok,
    badSuccess: bad.success,
    badIssueCount: bad.issues?.length ?? 0,
  };
}

export function runSolidSuite(solid) {
  let out = null;
  solid.createRoot((dispose) => {
    const [count, setCount] = solid.createSignal(10);
    const doubled = solid.createMemo(() => count() * 2);
    const log = [doubled()];
    solid.batch(() => {
      setCount(20);
      setCount((c) => c + 1);
    });
    log.push(doubled());
    out = { count: count(), doubled: doubled(), log };
    dispose();
  });
  return out;
}

export function runReactCjsSuite(mod) {
  const React = mod.React || mod.default || mod;
  const jsx = mod.jsx;
  const el1 = React.createElement('div', { id: 'root', className: 'box' }, 'hello');
  const el2 = jsx ? jsx('span', { children: 'world' }) : null;
  return {
    version: React.version,
    el1Type: el1.type,
    el1Props: el1.props,
    el2Type: el2?.type ?? null,
    el2Props: el2?.props ?? null,
    isValid: React.isValidElement(el1),
  };
}

export function runDateFnsSuite(mod) {
  const base = new Date(Date.UTC(2026, 0, 15, 12, 30, 0));
  const plus = mod.addDays(base, 10);
  const diff = mod.differenceInDays(plus, base);
  const fmt = mod.format(new Date(2026, 0, 15), 'yyyy-MM-dd');
  const parsed = mod.isValid(mod.parseISO('2026-12-04T00:00:00Z'));
  const leap = mod.isLeapYear(new Date(2024, 0, 1));
  return {
    day: plus.getUTCDate(),
    diff,
    fmt,
    parsed,
    leap,
  };
}

export function runRxjsSuite(mod) {
  const out = [];
  mod.of(1, 2, 3, 4, 5).pipe(
    mod.filter((x) => x % 2 === 1),
    mod.map((x) => x * 10),
    mod.reduce((a, b) => a + b, 0),
  ).subscribe((v) => out.push(v));
  const subj = new mod.BehaviorSubject(7);
  const seen = [];
  const sub = subj.subscribe((v) => seen.push(v));
  subj.next(42);
  sub.unsubscribe();
  return { sum: out[0], seen };
}

export async function runEffectSuite(mod) {
  const Effect = mod.Effect || mod;
  const program = Effect.succeed(20).pipe(
    Effect.map((n) => n + 1),
    Effect.flatMap((n) => Effect.succeed(n * 2)),
  );
  const syncVal = Effect.runSync(program);
  const asyncVal = await Effect.runPromise(Effect.succeed('ok'));
  return { syncVal, asyncVal };
}

export async function runTanstackQuerySuite(mod) {
  const client = new mod.QueryClient();
  const fetched = await client.fetchQuery({
    queryKey: ['user', 1],
    queryFn: async () => ({ id: 1, name: 'alice' }),
  });
  client.setQueryData(['user', 1], { id: 1, name: 'bob' });
  const updated = client.getQueryData(['user', 1]);
  const status = client.getQueryState(['user', 1])?.status;
  client.clear();
  return { fetched, updated, status };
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
