import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildDependencyGraph } from '../dist/index.mjs';

const binPath = fileURLToPath(new URL('../dist/bin/pulsec-analyze.mjs', import.meta.url));

test('CLI: --json, --cycles, --unused, --affected', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-analyze-cli-'));
  try {
    fs.writeFileSync(path.join(tmp, 'entry.ts'), `import { used } from './a.js'; export const main = used;\n`);
    fs.writeFileSync(path.join(tmp, 'a.ts'), `import { b } from './b.js'; export const used = b; export const unused = 1;\n`);
    fs.writeFileSync(path.join(tmp, 'b.ts'), `export const b = 2;\n`);

    const entry = path.join(tmp, 'entry.ts');
    const bFile = path.join(tmp, 'b.ts');

    // --json
    const jsonRes = spawnSync(process.execPath, [binPath, '--json', entry], { encoding: 'utf8' });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(Object.keys(parsed.nodes).length, 3);

    // --cycles (none -> exit 0)
    const cycRes = spawnSync(process.execPath, [binPath, '--cycles', '--json', entry], { encoding: 'utf8' });
    assert.equal(cycRes.status, 0);
    assert.deepEqual(JSON.parse(cycRes.stdout).cycles, []);

    // --unused
    const unusedRes = spawnSync(process.execPath, [binPath, '--unused', '--json', entry], { encoding: 'utf8' });
    assert.equal(unusedRes.status, 0);
    const unused = JSON.parse(unusedRes.stdout).unused;
    assert.equal(unused.length, 1);
    assert.equal(unused[0].name, 'unused');

    // --affected
    const affRes = spawnSync(process.execPath, [binPath, '--affected', bFile, '--json', entry], { encoding: 'utf8' });
    assert.equal(affRes.status, 0);
    assert.equal(JSON.parse(affRes.stdout).affected.length, 3);

    // Introduce cycle -> exit 1
    fs.writeFileSync(path.join(tmp, 'b.ts'), `import { used } from './a.js'; export const b = used;\n`);
    const cycFail = spawnSync(process.execPath, [binPath, '--cycles', '--json', entry], { encoding: 'utf8' });
    assert.equal(cycFail.status, 1);
    const cycFailParsed = JSON.parse(cycFail.stdout);
    assert.equal(cycFailParsed.cycles.length, 1);
    assert.equal(cycFailParsed.analyzedModules, 3);

    // Non-JSON --cycles and --unused include analyzed module count
    const cycText = spawnSync(process.execPath, [binPath, '--cycles', entry], { encoding: 'utf8' });
    assert.equal(cycText.status, 1);
    assert.match(cycText.stderr, /analyzed 3 modules/);

    const unusedText = spawnSync(process.execPath, [binPath, '--unused', entry], { encoding: 'utf8' });
    assert.equal(unusedText.status, 0);
    assert.match(unusedText.stdout, /analyzed 3 modules/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI & buildDependencyGraph: missing entry or --affected target exits 2 and names path', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-analyze-missing-'));
  try {
    const validEntry = path.join(tmp, 'entry.ts');
    const missingEntry = path.join(tmp, 'nope.tsx');
    const missingAffected = path.join(tmp, 'nope-affected.ts');
    fs.writeFileSync(validEntry, `export const ok = 1;\n`);

    // buildDependencyGraph throws on missing disk entry
    assert.throws(
      () => buildDependencyGraph({ entries: [missingEntry] }),
      (err) => err.code === 'ANALYZER_MISSING_ENTRY' && err.message.includes(missingEntry),
    );

    // buildDependencyGraph throws on missing virtual entry
    assert.throws(
      () => buildDependencyGraph({ entries: ['missing.ts'], files: { 'other.ts': 'export const x = 1;' } }),
      (err) => err.code === 'ANALYZER_MISSING_ENTRY' && err.message.includes('missing.ts'),
    );

    // CLI default mode with missing entry -> exit 2
    const defRes = spawnSync(process.execPath, [binPath, missingEntry], { encoding: 'utf8' });
    assert.equal(defRes.status, 2);
    assert.ok(defRes.stderr.includes('nope.tsx'), defRes.stderr);

    // CLI --cycles with missing entry -> exit 2
    const cycRes = spawnSync(process.execPath, [binPath, '--cycles', missingEntry], { encoding: 'utf8' });
    assert.equal(cycRes.status, 2);
    assert.ok(cycRes.stderr.includes('nope.tsx'), cycRes.stderr);

    // CLI --unused with missing entry -> exit 2
    const unusedRes = spawnSync(process.execPath, [binPath, '--unused', missingEntry], { encoding: 'utf8' });
    assert.equal(unusedRes.status, 2);
    assert.ok(unusedRes.stderr.includes('nope.tsx'), unusedRes.stderr);

    // CLI --affected with missing target -> exit 2
    const affRes = spawnSync(process.execPath, [binPath, '--affected', missingAffected, validEntry], { encoding: 'utf8' });
    assert.equal(affRes.status, 2);
    assert.ok(affRes.stderr.includes('nope-affected.ts'), affRes.stderr);

    // CLI --cycles / --unused with clean entry include module count
    const cleanCyc = spawnSync(process.execPath, [binPath, '--cycles', validEntry], { encoding: 'utf8' });
    assert.equal(cleanCyc.status, 0);
    assert.match(cleanCyc.stdout, /analyzed 1 modules/);

    const cleanUnused = spawnSync(process.execPath, [binPath, '--unused', validEntry], { encoding: 'utf8' });
    assert.equal(cleanUnused.status, 0);
    assert.match(cleanUnused.stdout, /analyzed 1 modules/);

    // CLI --help documents exit codes for --cycles and --unused
    const helpRes = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--cycles/);
    assert.match(helpRes.stdout, /--unused/);
    assert.match(helpRes.stdout, /Exit codes:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cycles through aliases in circular Vite project references', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'app'));
  const write = (name: string, data: string) => fs.writeFileSync(path.join(cwd, name), data);
  write('tsconfig.json', '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}');
  write('tsconfig.app.json', '{"references":[{"path":"./app"}]}');
  write('app/tsconfig.json', '{"references":[{"path":".."}],"compilerOptions":{"baseUrl":"src","paths":{"@/*":["*"]}}}');
  fs.mkdirSync(path.join(cwd, 'app/src'));
  write('app/src/a.ts', 'import "@/b"');
  write('app/src/b.ts', 'import "@/a"');
  const res = spawnSync(process.execPath, [binPath, '--cycles', '--json', '--tsconfig', 'tsconfig.json', 'app/src/a.ts'], { cwd, encoding: 'utf8' });
  assert.equal(res.status, 1, res.stderr + res.stdout);
  assert.equal(JSON.parse(res.stdout).cycles.length, 1);
});

test('project references keep per-project paths isolated, ignore missing refs, and memoize dense graphs', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-iso-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const write = (rel: string, data: string) => {
    const full = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  write('tsconfig.json', JSON.stringify({
    files: [],
    references: [
      { path: './packages/a' },
      { path: './packages/b' },
      { path: './packages/missing-ref' },
    ],
  }));
  write('packages/a/tsconfig.json', JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  write('packages/b/tsconfig.json', JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  write('packages/a/src/utils.ts', 'export const fromA = 1;\n');
  write('packages/b/src/entry.ts', 'import { fromB } from "@/utils";\nexport { fromB };\n');
  write('packages/b/src/utils.ts', 'import { fromB } from "@/entry";\nexport const fromB = fromB;\n');
  const res = spawnSync(process.execPath, [binPath, '--cycles', '--json', '--tsconfig', 'tsconfig.json', 'packages/b/src/entry.ts'], { cwd, encoding: 'utf8' });
  assert.equal(res.status, 1, res.stderr + res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.cycles.length, 1);
  assert.ok(parsed.cycles[0].every((f: string) => f.includes('packages/b/')), JSON.stringify(parsed.cycles));

  // Dense DAG of 24 references must load quickly without exponential blowup.
  const dense = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-dense-'));
  t.after(() => fs.rmSync(dense, { recursive: true, force: true }));
  const writeD = (rel: string, data: string) => {
    const full = path.join(dense, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  for (let i = 0; i < 24; i++) {
    const refs = [];
    for (let j = 0; j < i; j++) refs.push({ path: `../p${j}` });
    writeD(`p${i}/tsconfig.json`, JSON.stringify({ references: refs, compilerOptions: { paths: { [`@p${i}/*`]: ['./*'] } } }));
  }
  writeD('tsconfig.json', JSON.stringify({ files: [], references: [{ path: './p23' }] }));
  writeD('p23/entry.ts', 'export const ok = 1;\n');
  const t0 = performance.now();
  const denseRes = spawnSync(process.execPath, [binPath, '--cycles', '--tsconfig', 'tsconfig.json', 'p23/entry.ts'], { cwd: dense, encoding: 'utf8' });
  const elapsed = performance.now() - t0;
  assert.equal(denseRes.status, 0, denseRes.stderr + denseRes.stdout);
  assert.ok(elapsed < 5000, `dense references took too long: ${elapsed}ms`);

  // Root baseUrl must not shadow child project's own paths, and Nuxt-style out-of-dir include still resolves.
  const nuxt = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-nuxt-'));
  t.after(() => fs.rmSync(nuxt, { recursive: true, force: true }));
  const writeN = (rel: string, data: string) => {
    const full = path.join(nuxt, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeN('tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: '.' },
    references: [{ path: './.nuxt/tsconfig.app.json' }, { path: './packages/b' }],
  }));
  writeN('.nuxt/tsconfig.app.json', JSON.stringify({
    include: ['../app/**/*'],
    compilerOptions: { paths: { '~/*': ['../app/*'] } },
  }));
  writeN('app/a.ts', 'import "~/b";\n');
  writeN('app/b.ts', 'import "~/a";\n');
  writeN('utils.ts', 'export const rootUtils = 1;\n');
  writeN('packages/b/tsconfig.json', JSON.stringify({
    compilerOptions: { paths: { utils: ['./src/utils.ts'] } },
  }));
  writeN('packages/b/src/entry.ts', 'import "utils";\n');
  writeN('packages/b/src/utils.ts', 'import "./entry";\n');
  const nuxtRes = spawnSync(process.execPath, [binPath, '--cycles', '--json', '--tsconfig', 'tsconfig.json', 'app/a.ts'], { cwd: nuxt, encoding: 'utf8' });
  assert.equal(nuxtRes.status, 1, nuxtRes.stderr + nuxtRes.stdout);
  assert.equal(JSON.parse(nuxtRes.stdout).cycles.length, 1);
  const childRes = spawnSync(process.execPath, [binPath, '--cycles', '--json', '--tsconfig', 'tsconfig.json', 'packages/b/src/entry.ts'], { cwd: nuxt, encoding: 'utf8' });
  assert.equal(childRes.status, 1, childRes.stderr + childRes.stdout);
  assert.equal(JSON.parse(childRes.stdout).cycles.length, 1);
});

test('project references scope isolation, missing ref extends tolerance, and extends/include edge cases', async t => {
  const { createResolver, buildDependencyGraph } = await import('../dist/index.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel: string, data: string) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };

  // 1) Sibling project baseUrl/paths must not leak into unrelated projects, node_modules, or builtins.
  write('tsconfig.json', JSON.stringify({
    files: [],
    references: [
      { path: './packages/core' },
      { path: './packages/web' },
      { path: './packages/a' },
      { path: './packages/b' },
      { path: './tsconfig.node.json' },
    ],
  }));
  write('packages/core/tsconfig.json', JSON.stringify({ include: ['src/**/*'] }));
  write('packages/core/src/bus.ts', 'import "events";\nimport "config";\nexport const bus = 1;\n');
  write('packages/web/tsconfig.json', JSON.stringify({
    include: ['src/**/*'],
    compilerOptions: { baseUrl: './src' },
  }));
  write('packages/web/src/events.ts', 'import { bus } from "../../core/src/bus";\nexport const ev = bus;\n');
  write('packages/web/src/config.ts', 'export const cfg = 1;\n');
  write('node_modules/dep/index.js', 'import "events";\n');
  write('packages/a/tsconfig.json', JSON.stringify({
    include: ['src/**/*'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  write('packages/a/src/only-a.ts', 'export const a = 1;\n');
  write('packages/b/tsconfig.json', JSON.stringify({
    include: ['src/**/*'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  write('packages/b/src/entry.ts', 'import "@/only-a";\n');
  // 2) Missing `extends` in a referenced tsconfig must warn and continue instead of throwing.
  write('tsconfig.node.json', JSON.stringify({
    extends: '@tsconfig/nonexistent-node22/tsconfig.json',
    include: ['scripts/**/*'],
  }));

  const resolver = createResolver({ tsconfig: path.join(root, 'tsconfig.json') });
  const coreBus = path.join(root, 'packages/core/src/bus.ts');
  assert.deepEqual(resolver.resolve(coreBus, 'events'), { path: null, external: true, builtin: true });
  assert.equal(resolver.resolve(coreBus, 'config').path, null);
  assert.deepEqual(resolver.resolve(path.join(root, 'node_modules/dep/index.js'), 'events'), { path: null, external: true, builtin: true });
  assert.equal(resolver.resolve(path.join(root, 'packages/b/src/entry.ts'), '@/only-a').path, null);
  // No false cycle between core/src/bus.ts and web/src/events.ts via bare "events".
  const graph = buildDependencyGraph({ entry: path.join(root, 'packages/web/src/events.ts'), tsconfig: path.join(root, 'tsconfig.json') });
  assert.deepEqual(graph.findCycles(), []);

  // 3) Same-directory multiple tsconfigs distinguish by `include`, child extending root preserves `${configDir}`,
  //    and `extends` does not inherit `references`.
  const multi = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-multi-'));
  t.after(() => fs.rmSync(multi, { recursive: true, force: true }));
  const writeM = (rel: string, data: string) => {
    const full = path.join(multi, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeM('base-with-ref.json', JSON.stringify({
    references: [{ path: './should-not-inherit' }],
    compilerOptions: { paths: { '@shared/*': ['${configDir}/shared/*'] } },
  }));
  writeM('should-not-inherit/tsconfig.json', JSON.stringify({
    include: ['../src/**/*'],
    compilerOptions: { paths: { '@leaked/*': ['./src/*'] } },
  }));
  writeM('should-not-inherit/src/x.ts', 'export const x = 1;\n');
  writeM('tsconfig.json', JSON.stringify({
    extends: './base-with-ref.json',
    files: [],
    references: [
      { path: './tsconfig.app.json' },
      { path: './tsconfig.test.json' },
      { path: './packages/child' },
    ],
  }));
  writeM('tsconfig.app.json', JSON.stringify({
    include: ['src/**/*'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeM('tsconfig.test.json', JSON.stringify({
    include: ['test/**/*'],
    compilerOptions: { paths: { '@/*': ['./test-helpers/*'] } },
  }));
  writeM('src/main.ts', 'export const m = 1;\n');
  writeM('src/util.ts', 'export const u = 1;\n');
  writeM('test/spec.ts', 'export const s = 1;\n');
  writeM('test-helpers/util.ts', 'export const tu = 1;\n');
  writeM('packages/child/tsconfig.json', JSON.stringify({
    extends: '../../tsconfig.json',
    include: ['src/**/*'],
  }));
  writeM('packages/child/src/index.ts', 'export const c = 1;\n');
  writeM('packages/child/shared/helper.ts', 'export const h = 1;\n');

  const multiResolver = createResolver({ tsconfig: path.join(multi, 'tsconfig.json') });
  const norm = (p: string | null) => p?.replaceAll('\\', '/') ?? null;
  assert.equal(norm(multiResolver.resolve(path.join(multi, 'src/main.ts'), '@/util').path), norm(path.join(multi, 'src/util.ts')));
  assert.equal(norm(multiResolver.resolve(path.join(multi, 'test/spec.ts'), '@/util').path), norm(path.join(multi, 'test-helpers/util.ts')));
  // Child extending root expands `${configDir}` to child's directory.
  assert.equal(norm(multiResolver.resolve(path.join(multi, 'packages/child/src/index.ts'), '@shared/helper').path), norm(path.join(multi, 'packages/child/shared/helper.ts')));
  // Parent's `references` are not inherited through `extends`.
  assert.equal(multiResolver.resolve(path.join(multi, 'src/main.ts'), '@leaked/x').path, null);

  // 4) Round-2 regressions: import-reached file fallback to ancestor configDir, deeper project beats outer **/*.ts,
  //    memoKey distinguishes collectReferences, paths-less ref blocks outer baseUrl, exclude /* & dot-dir globs.
  const r2 = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-r2-'));
  t.after(() => fs.rmSync(r2, { recursive: true, force: true }));
  const writeR2 = (rel: string, data: string) => {
    const full = path.join(r2, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeR2('tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: './src' },
    references: [
      { path: './tsconfig.vitest.json' },
      { path: './tsconfig.app.json' },
      { path: './packages/ng' },
      { path: './packages/inner' },
      { path: './packages/plain' },
    ],
  }));
  writeR2('src/events.ts', 'export const ownEvents = 1;\n');
  writeR2('shared/u.ts', 'export const sharedU = 1;\n');
  // `tsconfig.vitest.json` extends `tsconfig.app.json` and appears first; `tsconfig.app.json`'s own references must still load.
  writeR2('tsconfig.vitest.json', JSON.stringify({
    extends: './tsconfig.app.json',
    include: ['src/**/__tests__/**/*'],
    exclude: [],
    compilerOptions: { paths: { '@/*': ['./test-mocks/*'] } },
  }));
  writeR2('tsconfig.app.json', JSON.stringify({
    include: ['**/*.ts'],
    exclude: ['src/**/__tests__/*'],
    references: [{ path: './packages/subref' }],
    compilerOptions: { paths: { '@/*': ['./shared/*'] } },
  }));
  writeR2('packages/subref/tsconfig.json', JSON.stringify({
    compilerOptions: { paths: { '@sub/*': ['./src/*'] } },
  }));
  writeR2('packages/subref/src/a.ts', 'export const a = 1;\n');
  writeR2('packages/subref/src/b.ts', 'export const b = 1;\n');
  writeR2('test-mocks/u.ts', 'export const mockU = 1;\n');
  writeR2('src/__tests__/helpers/b.ts', 'export const helper = 1;\n');
  writeR2('.storybook/main.ts', 'export const sb = 1;\n');
  // Angular/Nx style: `files: ["src/main.ts"]` + `include: ["src/**/*.d.ts"]`
  writeR2('packages/ng/tsconfig.json', JSON.stringify({
    files: ['src/main.ts'],
    include: ['src/**/*.d.ts'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeR2('packages/ng/src/x.ts', 'export const x = 1;\n');
  writeR2('packages/ng/src/y.ts', 'export const y = 1;\n');
  // Inner project without `include` must beat outer `tsconfig.app.json` (`include: ["**/*.ts"]`).
  writeR2('packages/inner/tsconfig.json', JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeR2('packages/inner/src/main.ts', 'export const m = 1;\n');
  writeR2('packages/inner/src/u.ts', 'export const innerU = 1;\n');
  // Referenced project without `paths`/`baseUrl` still owns its files and blocks outer `baseUrl`.
  writeR2('packages/plain/tsconfig.json', JSON.stringify({ include: ['src/**/*'] }));
  writeR2('packages/plain/src/index.ts', 'import "events";\n');

  const r2Res = createResolver({ tsconfig: path.join(r2, 'tsconfig.json') });
  assert.equal(norm(r2Res.resolve(path.join(r2, 'packages/ng/src/x.ts'), '@/y').path), norm(path.join(r2, 'packages/ng/src/y.ts')));
  assert.equal(norm(r2Res.resolve(path.join(r2, 'packages/inner/src/main.ts'), '@/u').path), norm(path.join(r2, 'packages/inner/src/u.ts')));
  assert.equal(norm(r2Res.resolve(path.join(r2, 'packages/subref/src/a.ts'), '@sub/b').path), norm(path.join(r2, 'packages/subref/src/b.ts')));
  assert.equal(norm(r2Res.resolve(path.join(r2, 'src/__tests__/helpers/b.ts'), '@/u').path), norm(path.join(r2, 'test-mocks/u.ts')));
  assert.deepEqual(r2Res.resolve(path.join(r2, 'packages/plain/src/index.ts'), 'events'), { path: null, external: true, builtin: true });
  assert.equal(r2Res.resolve(path.join(r2, '.storybook/main.ts'), '@/u').path, null);

  // 5) Round-3 regressions: outer explicit test include beats inner non-matching project, entry-only `include`
  //    falls back to nearest non-excluded ancestor, ancestor beats longer non-ancestor, broken ref does not hijack,
  //    and `exclude` matches dot-prefixed paths and directory prefixes.
  const r3 = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-r3-'));
  t.after(() => fs.rmSync(r3, { recursive: true, force: true }));
  const writeR3 = (rel: string, data: string) => {
    const full = path.join(r3, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeR3('tsconfig.json', JSON.stringify({
    files: [],
    references: [
      { path: './tsconfig.broken.json' },
      { path: './packages/a' },
      { path: './tsconfig.test.json' },
      { path: './packages/entry-only' },
      { path: './apps/web-application' },
      { path: './packages/shared' },
      { path: './tsconfig.stories.json' },
    ],
  }));
  writeR3('tsconfig.broken.json', '{ invalid json');
  writeR3('packages/a/tsconfig.json', JSON.stringify({
    include: ['src'],
    compilerOptions: { paths: { '@a/*': ['./src/*'] } },
  }));
  writeR3('packages/a/test/x.ts', 'import "@test/h";\n');
  writeR3('tsconfig.test.json', JSON.stringify({
    include: ['packages/*/test/**/*'],
    compilerOptions: { paths: { '@test/*': ['./test-utils/*'] } },
  }));
  writeR3('test-utils/h.ts', 'export const h = 1;\n');
  writeR3('packages/entry-only/tsconfig.json', JSON.stringify({
    include: ['src/index.ts'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeR3('packages/entry-only/src/x.ts', 'import "@/y";\n');
  writeR3('packages/entry-only/src/y.ts', 'export const y = 1;\n');
  writeR3('apps/web-application/tsconfig.json', JSON.stringify({
    include: ['src', '../../packages/shared/src'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeR3('apps/web-application/src/u.ts', 'export const appU = 1;\n');
  writeR3('packages/shared/tsconfig.json', JSON.stringify({
    include: ['src'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeR3('packages/shared/src/a.ts', 'import "@/u";\n');
  writeR3('packages/shared/src/u.ts', 'export const sharedU = 1;\n');
  writeR3('tsconfig.stories.json', JSON.stringify({
    include: ['.storybook/**/*'],
    exclude: ['**/*.stories.ts', 'src/**/test-*'],
    compilerOptions: { paths: { '@sb/*': ['./src/*'] } },
  }));
  writeR3('src/s.ts', 'export const s = 1;\n');
  writeR3('.storybook/foo.stories.ts', 'import "@sb/s";\n');

  const r3Res = createResolver({ tsconfig: path.join(r3, 'tsconfig.json') });
  assert.equal(norm(r3Res.resolve(path.join(r3, 'packages/a/test/x.ts'), '@test/h').path), norm(path.join(r3, 'test-utils/h.ts')));
  assert.equal(norm(r3Res.resolve(path.join(r3, 'packages/entry-only/src/x.ts'), '@/y').path), norm(path.join(r3, 'packages/entry-only/src/y.ts')));
  assert.equal(norm(r3Res.resolve(path.join(r3, 'packages/shared/src/a.ts'), '@/u').path), norm(path.join(r3, 'packages/shared/src/u.ts')));
  assert.equal(r3Res.resolve(path.join(r3, '.storybook/foo.stories.ts'), '@sb/s').path, null);

  // 6) Round-4 regressions: Vite root `paths` + `include` with `./tsconfig.node.json` reference,
  //    Cypress out-of-dir `include` alongside ancestor `files`, and nested dot dir `src/.gen/a.ts`.
  const viteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-vite-'));
  t.after(() => fs.rmSync(viteRoot, { recursive: true, force: true }));
  const writeV = (rel: string, data: string) => {
    const full = path.join(viteRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeV('tsconfig.json', JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
    include: ['src'],
    references: [{ path: './tsconfig.node.json' }],
  }));
  writeV('tsconfig.node.json', JSON.stringify({ include: ['vite.config.ts'] }));
  writeV('src/App.tsx', 'import { x } from "@/lib/x";\nexport const App = () => x;\n');
  writeV('src/lib/x.ts', 'export const x = 1;\n');
  const viteGraph = buildDependencyGraph({
    entry: path.join(viteRoot, 'src/App.tsx'),
    tsconfig: path.join(viteRoot, 'tsconfig.json'),
  });
  assert.equal(viteGraph.getAffectedModules(path.join(viteRoot, 'src/lib/x.ts')).length, 2);

  const cyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-cy-'));
  t.after(() => fs.rmSync(cyRoot, { recursive: true, force: true }));
  const writeC = (rel: string, data: string) => {
    const full = path.join(cyRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeC('tsconfig.json', JSON.stringify({
    files: [],
    references: [{ path: './app' }, { path: './cypress' }],
  }));
  writeC('app/tsconfig.json', JSON.stringify({
    files: ['src/main.ts'],
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }));
  writeC('app/src/main.ts', 'export const m = 1;\n');
  writeC('app/src/a.cy.ts', 'import "@cy/h";\n');
  writeC('app/src/.gen/a.ts', 'import "@/b";\n');
  writeC('app/src/b.ts', 'export const b = 1;\n');
  writeC('cypress/tsconfig.json', JSON.stringify({
    include: ['../**/*.cy.ts'],
    compilerOptions: { paths: { '@cy/*': ['./support/*'] } },
  }));
  writeC('cypress/support/h.ts', 'export const h = 1;\n');
  const cyRes = createResolver({ tsconfig: path.join(cyRoot, 'tsconfig.json') });
  assert.equal(norm(cyRes.resolve(path.join(cyRoot, 'app/src/a.cy.ts'), '@cy/h').path), norm(path.join(cyRoot, 'cypress/support/h.ts')));
  assert.equal(norm(cyRes.resolve(path.join(cyRoot, 'app/src/.gen/a.ts'), '@/b').path), norm(path.join(cyRoot, 'app/src/b.ts')));

  // Round-5 Should Fix: same-directory referenced project with `files` must not hide root's own `baseUrl`/`include`.
  const sameDirRef = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-refs-samedir-'));
  t.after(() => fs.rmSync(sameDirRef, { recursive: true, force: true }));
  const writeS = (rel: string, data: string) => {
    const full = path.join(sameDirRef, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  writeS('tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: './src' },
    include: ['src'],
    references: [{ path: './tsconfig.node.json' }],
  }));
  writeS('tsconfig.node.json', JSON.stringify({
    compilerOptions: { baseUrl: '.' },
    files: ['vite.config.ts'],
  }));
  writeS('src/main.ts', 'import "config/env";\n');
  writeS('src/config/env.ts', 'export const env = "src";\n');
  writeS('config/env.ts', 'export const env = "root";\n');
  const sameDirRes = createResolver({ tsconfig: path.join(sameDirRef, 'tsconfig.json') });
  assert.equal(norm(sameDirRes.resolve(path.join(sameDirRef, 'src/main.ts'), 'config/env').path), norm(path.join(sameDirRef, 'src/config/env.ts')));
});
