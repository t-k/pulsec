import { hash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import fs, { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkFiles, createProject } from '../dist/index.mjs'
import { collectTs7Probes, detectTs7Native, parseTscDiagnostics, PREBUILT_RELEASE_VERSION, resolveNativeCheckCBin, runTs7TscDetailed } from '../dist/ts7-native.mjs'
import { resolveNativeCheckCBin as runtimeResolveNativeCheckCBin } from '../dist/runtime.mjs'

const checkCli = resolve(import.meta.dirname, '../dist/bin/pulsec-check.mjs')
const nativeCheckBin = resolve(import.meta.dirname, '../build/pulsec-check-c')

function cleanupTempDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 })
  } catch (err) {
    if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) throw err
  }
}

function makeFakeTs7Project(t, { version = '7.1.2', tsconfig, files = {}, tscScript } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-native-')))
  t.after(() => cleanupTempDir(dir))

  const tsDir = join(dir, 'node_modules', 'typescript')
  const binDir = join(tsDir, 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(
    join(tsDir, 'package.json'),
    JSON.stringify({ name: 'typescript', version, bin: { tsc: 'bin/tsc' } }),
  )

  const countDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-count-')))
  t.after(() => cleanupTempDir(countDir))
  const countFile = join(countDir, '.tsc-invocations.json')
  const defaultScript = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const countFile = ${JSON.stringify(countFile)};
let calls = [];
try { calls = JSON.parse(fs.readFileSync(countFile, 'utf8')); } catch {}
calls.push(process.argv.slice(2));
fs.writeFileSync(countFile, JSON.stringify(calls));
const mode = process.env.FAKE_TSC_MODE || 'clean';
function emitListFiles() {
  if (!process.argv.includes('--listFiles') || process.env.FAKE_TSC_NO_LIST === '1') return;
  const extra = (process.env.FAKE_TSC_EXTRA_FILES || '').split(',').filter(Boolean);
  const root = ${JSON.stringify(dir)};
  const srcDir = path.join(root, 'src');
  if (fs.existsSync(srcDir)) {
    for (const f of fs.readdirSync(srcDir)) {
      const full = path.join(srcDir, f);
      if (fs.statSync(full).isFile()) process.stdout.write(full + '\\n');
    }
  }
  for (const rel of extra) {
    const full = path.resolve(root, rel);
    if (fs.existsSync(full)) process.stdout.write(full + '\\n');
  }
}
if (mode === 'reference' && !fs.existsSync('lib/dist/x.d.ts')) {
  console.log("src/a.ts(1,1): error TS6305: Output file 'lib/dist/x.d.ts' has not been built.");
  emitListFiles();
  process.exit(2);
}
if (mode === 'clean') {
  emitListFiles();
  process.exit(0);
}
if (mode === 'errors') {
  process.stdout.write(
    "src/a.ts(2,7): error TS2322: Type '{ a: string; }' is not assignable to type '{ a: number; }'.\\n" +
    "  Types of property 'a' are incompatible.\\n" +
    "    Type 'string' is not assignable to type 'number'.\\n" +
    "src/a.ts(3,1): warning TS6133: 'unused' is declared but its value is never read.\\n" +
    "error TS18003: No inputs were found in config file 'extra.json'.\\n"
  );
  emitListFiles();
  process.exit(2);
}
if (mode === 'fatal') {
  process.stderr.write('fatal: simulated native tsc crash\\n');
  process.exit(1);
}
emitListFiles();
process.exit(0);
`
  const tscBin = join(binDir, 'tsc')
  writeFileSync(tscBin, tscScript ?? defaultScript)
  chmodSync(tscBin, 0o755)

  // Default tsconfig uses noPropertyAccessFromIndexSignature: true so pulsec-check-c declines with exit 2
  const cfg = tsconfig ?? {
    compilerOptions: {
      strict: true,
      noPropertyAccessFromIndexSignature: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      noEmit: true,
      types: [],
    },
    include: ['src'],
  }
  if (cfg !== null) {
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(cfg, null, 2))
  }

  const defaultFiles = Object.keys(files).length
    ? files
    : {
        'src/a.ts': "export const ok = 1;\nconst x: { a: number } = { a: 'bad' };\nconst unused = 2;\n",
      }
  for (const [rel, content] of Object.entries(defaultFiles)) {
    const full = join(dir, rel)
    mkdirSync(dirnameSafe(full), { recursive: true })
    writeFileSync(full, content)
  }

  function getInvocations() {
    if (!existsSync(countFile)) return []
    return JSON.parse(readFileSync(countFile, 'utf8'))
  }

  return { dir, tscBin, countFile, getInvocations }
}

function dirnameSafe(p) {
  return resolve(p, '..')
}

test('parseTscDiagnostics parses file errors, multi-line chains, global errors, and UTF-16 start offsets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-parse-'))
  t.after(() => cleanupTempDir(dir))
  mkdirSync(join(dir, 'src', '(app)'), { recursive: true })
  // Include UTF-8 BOM and CRLF to verify BOM-free UTF-16 offset calculation
  writeFileSync(join(dir, 'src', '(app)', 'page.ts'), '\uFEFFconst a = 1;\r\nconst b: number = "x";\r\n')

  const raw = [
    "src/(app)/page.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    '  Nested reason line 1.',
    '    Nested reason line 2.',
    'src/(app)/page.ts(1,7): warning TS6133: Unused variable.',
    "error TS6053: File 'missing.ts' not found.",
  ].join('\r\n')

  const parsed = parseTscDiagnostics(raw, dir)
  assert.equal(parsed.length, 3)

  assert.equal(parsed[0].fileName, resolve(dir, 'src/(app)/page.ts'))
  assert.equal(parsed[0].line, 2)
  assert.equal(parsed[0].column, 7)
  assert.equal(parsed[0].code, 2322)
  assert.equal(parsed[0].category, 'error')
  assert.equal(
    parsed[0].message,
    "Type 'string' is not assignable to type 'number'.\n  Nested reason line 1.\n    Nested reason line 2.",
  )
  // "const a = 1;\r\n" is 14 chars + col 7 (index 6) = 20
  assert.equal(parsed[0].start, 20)

  assert.equal(parsed[1].code, 6133)
  assert.equal(parsed[1].category, 'warning')
  assert.equal(parsed[1].start, 6)

  assert.deepEqual(parsed[2], {
    code: 6053,
    category: 'error',
    message: "File 'missing.ts' not found.",
  })
})

test('CLI clean TS 7 project falls through from pulsec-check-c (exit 2) to native tsc 7 (exit 0)', (t) => {
  const { dir, getInvocations } = makeFakeTs7Project(t)
  const detected = detectTs7Native({ tsconfig: join(dir, 'tsconfig.json') }, [], dir)
  assert.equal(detected?.version, '7.1.2')

  const res = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--json'], {
    cwd: dir,
    env: { ...process.env, FAKE_TSC_MODE: 'clean' },
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), [])
  const calls = getInvocations()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, 5), ['--noEmit', '--pretty', 'false', '--listFiles', '-p'])
})

test('CLI parses TS 7 errors, multi-line chains, and global diagnostics in text and --json formats', (t) => {
  const { dir } = makeFakeTs7Project(t)

  const jsonRes = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--json'], {
    cwd: dir,
    env: { ...process.env, FAKE_TSC_MODE: 'errors' },
    encoding: 'utf8',
  })
  assert.equal(jsonRes.status, 1, jsonRes.stderr)
  const diags = JSON.parse(jsonRes.stdout)
  assert.equal(diags.length, 3)
  assert.equal(diags[0].code, 2322)
  assert.equal(diags[0].category, 'error')
  assert.equal(diags[0].fileName, resolve(dir, 'src/a.ts'))
  assert.equal(diags[0].line, 2)
  assert.equal(diags[0].column, 7)
  assert.equal(typeof diags[0].start, 'number')
  assert.match(diags[0].message, /Types of property 'a' are incompatible/)
  assert.match(diags[0].message, /Type 'string' is not assignable to type 'number'/)
  assert.equal(diags[1].code, 6133)
  assert.equal(diags[1].category, 'warning')
  assert.equal(diags[2].code, 18003)
  assert.equal(diags[2].fileName, undefined)

  const textRes = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json'], {
    cwd: dir,
    env: { ...process.env, FAKE_TSC_MODE: 'errors' },
    encoding: 'utf8',
  })
  assert.equal(textRes.status, 1, textRes.stderr)
  assert.match(textRes.stdout, /src[\\/]a\.ts:2:7 error TS2322/)
  assert.match(textRes.stdout, /error TS18003 No inputs were found/)
})

test('CLI --cache-dir serves warm cache hits without spawning tsc and invalidates on .ts, tsconfig, or added file edits', (t) => {
  const { dir, getInvocations } = makeFakeTs7Project(t)
  // Place cacheDir inside the project directory to verify it does not self-invalidate
  const cacheDir = join(dir, '.check-cache')
  const runCli = () =>
    spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--cache-dir', cacheDir, '--json'], {
      cwd: dir,
      env: { ...process.env, FAKE_TSC_MODE: 'clean' },
      encoding: 'utf8',
    })

  // 1. Cold run -> invokes fake tsc
  const r1 = runCli()
  assert.equal(r1.status, 0, r1.stderr)
  assert.deepEqual(JSON.parse(r1.stdout), [])
  assert.equal(getInvocations().length, 1)

  // 2. Warm run -> cache hit, counter stays at 1
  const r2 = runCli()
  assert.equal(r2.status, 0, r2.stderr)
  assert.deepEqual(JSON.parse(r2.stdout), [])
  assert.equal(getInvocations().length, 1)

  // 3. Edit a .ts file -> cache miss, counter becomes 2
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const ok = 2;\n')
  const r3 = runCli()
  assert.equal(r3.status, 0, r3.stderr)
  assert.equal(getInvocations().length, 2)

  // 4. Edit tsconfig.json -> cache miss, counter becomes 3
  const cfg = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8'))
  cfg.compilerOptions.target = 'ES2023'
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(cfg, null, 2))
  const r4 = runCli()
  assert.equal(r4.status, 0, r4.stderr)
  assert.equal(getInvocations().length, 3)

  // 5. Add a new .ts file -> cache miss, counter becomes 4
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 3;\n')
  const r5 = runCli()
  assert.equal(r5.status, 0, r5.stderr)
  assert.equal(getInvocations().length, 4)
})

test('CLI handles non-diagnostic fatal failures cleanly without caching broken results', (t) => {
  const { dir, getInvocations } = makeFakeTs7Project(t)
  const cacheDir = join(dir, '.cache-fatal')

  // 1. Missing tsconfig on TS 7 fallback -> exit 2, no cache written
  const missing = spawnSync(
    process.execPath,
    [checkCli, '-p', 'does-not-exist.json', '--cache-dir', cacheDir],
    {
      cwd: dir,
      env: { ...process.env, FAKE_TSC_MODE: 'clean', PULSEC_CHECK_NO_NATIVE: '1' },
      encoding: 'utf8',
    },
  )
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /Cannot find tsconfig/)
  assert.equal(getInvocations().length, 0)

  // 2. Fatal tsc crash (non-zero exit with no diagnostics) -> exit 2, nothing cached
  const fatal = spawnSync(
    process.execPath,
    [checkCli, '-p', 'tsconfig.json', '--cache-dir', cacheDir],
    {
      cwd: dir,
      env: { ...process.env, FAKE_TSC_MODE: 'fatal' },
      encoding: 'utf8',
    },
  )
  assert.equal(fatal.status, 2)
  assert.match(fatal.stderr, /simulated native tsc crash/)
  assert.equal(getInvocations().length, 1)
  const snapshots = existsSync(cacheDir) ? readdirSync(cacheDir) : []
  assert.equal(snapshots.length, 0)

  // 3. Subsequent clean run succeeds and populates cache
  const recovered = spawnSync(
    process.execPath,
    [checkCli, '-p', 'tsconfig.json', '--cache-dir', cacheDir, '--json'],
    {
      cwd: dir,
      env: { ...process.env, FAKE_TSC_MODE: 'clean' },
      encoding: 'utf8',
    },
  )
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.equal(getInvocations().length, 2)
})

test(
  'CLI tries pulsec-check-c first on supported strict project before TS 7 native tsc',
  { skip: !existsSync(nativeCheckBin) ? 'pulsec-check-c binary not built' : false },
  (t) => {
    const { dir, getInvocations } = makeFakeTs7Project(t, {
      tsconfig: {
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          types: [],
        },
        include: ['src'],
      },
      files: {
        'src/a.ts': 'export const value: number = 42;\n',
      },
    })

    const res = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--json'], {
      cwd: dir,
      env: { ...process.env, FAKE_TSC_MODE: 'fatal' },
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout), [])
    // pulsec-check-c handled it directly, so fake tsc was never spawned
    assert.equal(getInvocations().length, 0)
  },
)

test('Programmatic API (checkFiles and createProject) supports TS 7 native tsc and incremental cache', (t) => {
  const { dir, getInvocations } = makeFakeTs7Project(t)
  const tsconfig = join(dir, 'tsconfig.json')
  const cacheDir = join(dir, '.prog-cache')
  const prevMode = process.env.FAKE_TSC_MODE
  const prevCwd = process.cwd()
  process.chdir(dir)
  try {
    process.env.FAKE_TSC_MODE = 'errors'
    const oneShot = checkFiles([], { tsconfig })
    assert.equal(oneShot.length, 3)
    assert.equal(oneShot[0].code, 2322)
    assert.equal(getInvocations().length, 1)

    // createProject with cacheDir: miss -> in-memory hit -> disk hit on fresh project
    const project = createProject({ tsconfig, cacheDir })
    const first = project.check()
    assert.equal(first.length, 3)
    assert.equal(project.stats.misses, 1)
    assert.equal(project.stats.hits, 0)
    assert.equal(project.stats.programs, 0)
    assert.equal(getInvocations().length, 2)

    // Mutating returned array does not corrupt cached results
    first[0].code = 0
    const second = project.check()
    assert.equal(second[0].code, 2322)
    assert.equal(project.stats.hits, 1)
    assert.equal(getInvocations().length, 2)

    const fresh = createProject({ tsconfig, cacheDir })
    const third = fresh.check()
    assert.equal(third[0].code, 2322)
    assert.equal(fresh.stats.hits, 1)
    assert.equal(fresh.stats.misses, 0)
    assert.equal(getInvocations().length, 2)

    // Explicit file list without tsconfig
    process.env.FAKE_TSC_MODE = 'clean'
    const fileOnly = checkFiles([join(dir, 'src', 'a.ts')])
    assert.deepEqual(fileOnly, [])
    const lastCall = getInvocations().at(-1)
    assert.ok(lastCall.includes(resolve(dir, 'src', 'a.ts')))
  } finally {
    process.chdir(prevCwd)
    if (prevMode === undefined) delete process.env.FAKE_TSC_MODE
    else process.env.FAKE_TSC_MODE = prevMode
  }
})

function enterFakeTs7Project(t, options = {}) {
  const fixture = makeFakeTs7Project(t, options)
  const previous = process.cwd()
  process.chdir(fixture.dir)
  t.after(() => process.chdir(previous))
  return fixture
}

for (const version of ['check-ts7-1', 'check-ts7-13', 'check-ts7-14', 'check-ts7-15', 'check-ts7-16', 'check-ts7-17', 'check-ts7-18', 'check-ts7-19', 'check-ts7-20', 'check-ts7-21', 'check-ts7-22', 'check-ts7-23', 'check-ts7-24', 'check-ts7-25', 'check-ts7-26', 'check-ts7-27', 'check-ts7-28', 'check-ts7-29', 'check-ts7-30', 'check-ts7-31', 'check-ts7-32', 'check-ts7-33', 'check-ts7-34', 'check-ts7-35', 'check-ts7-36']) {
  test('TS 7 cache rejects a valid ' + version + ' snapshot', t => {
    const { dir, getInvocations } = enterFakeTs7Project(t)
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = join(dir, '.cache')
    const info = detectTs7Native({ tsconfig }, [])
    assert.ok(info)
    const keyOf = (value: unknown) => hash('sha256', JSON.stringify(value), 'hex')
    const base = keyOf([version, info.version, info.tscPath, process.platform, process.cwd(), tsconfig, []])
    const key = keyOf([base, 'check'])
    const record = { probes: [], results: [] }
    mkdirSync(cacheDir)
    writeFileSync(join(cacheDir, '.pulsec-' + key + '.snapshot'), JSON.stringify({ record, checksum: keyOf([key, record]) }))
    const project = createProject({ tsconfig, cacheDir })
    const result = project.check()
    assert.equal(project.stats.hits, 0)
    assert.equal(getInvocations().length, 1)
    assert.deepEqual(result, createProject({ tsconfig }).check())
  })
}

test('TS 7 cache invalidates when a dependency switches types without editing declarations', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t, {
    files: {
      'src/a.ts': "import 'dep'",
      'node_modules/dep/package.json': JSON.stringify({ types: 'number.d.ts' }),
      'node_modules/dep/number.d.ts': 'export declare const x: number',
      'node_modules/dep/string.d.ts': 'export declare const x: string',
    },
  })
  const previous = process.env.FAKE_TSC_EXTRA_FILES
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_TSC_EXTRA_FILES
    else process.env.FAKE_TSC_EXTRA_FILES = previous
  })
  process.env.FAKE_TSC_EXTRA_FILES = 'node_modules/dep/number.d.ts'
  const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
  const project = createProject(options)
  project.check()
  createProject(options).check()
  assert.equal(getInvocations().length, 1)
  writeFileSync(join(dir, 'node_modules/dep/package.json'), JSON.stringify({ types: 'string.d.ts' }))
  process.env.FAKE_TSC_EXTRA_FILES = 'node_modules/dep/string.d.ts'
  project.check()
  assert.equal(getInvocations().length, 2)
})

test('TS 7 probes scoped package manifests above listed declaration directories', t => {
  const { dir } = makeFakeTs7Project(t)
  const listed = ['node_modules/@scope/pkg/types/index.d.ts']
  const { probes } = collectTs7Probes([], {}, null, [], dir, listed)
  const manifests = probes.filter(([kind]) => kind === 'fileExists').map(([, path]) => path)
  assert.ok(manifests.includes(join(dir, 'node_modules/@scope/pkg/package.json')))
  assert.ok(manifests.includes(join(dir, 'package.json')))
})

for (const [name, base] of [
  ['configDir', { include: ['${configDir}/src/**/*.ts'] }],
  ['explicit empty exclude', { exclude: [] }],
] as const) {
  test(`TS 7 cache tracks additions with inherited ${name}`, t => {
    const { dir, getInvocations } = enterFakeTs7Project(t, {
      tsconfig: {
        extends: './configs/base.json',
        ...(name === 'configDir' ? {} : { include: ['src/**/*.ts'], compilerOptions: { outDir: 'src/generated' } }),
      },
      files: {
        'configs/base.json': JSON.stringify(base),
        'src/a.ts': 'export {}',
        'src/generated/existing.ts': 'export {}',
      },
    })
    const project = createProject({ tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') })
    project.check()
    project.check()
    assert.equal(getInvocations().length, 1)
    writeFileSync(join(dir, 'src/generated/added.ts'), 'export {}')
    project.check()
    assert.equal(getInvocations().length, 2)
  })
}

test('TS 7 cache accepts depth 32 and declines depth 33', t => {
  const { dir } = makeFakeTs7Project(t)
  const deep = join(dir, 'src', 'd/'.repeat(32))
  mkdirSync(deep, { recursive: true })
  const collect = () => collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir)
  assert.equal(collect().complete, true)
  mkdirSync(join(deep, 'child'))
  assert.equal(collect().complete, false)
})

test('TS 7 cache tracks nested additions and deletions when files and include share a directory', t => {
  const { dir, getInvocations } = makeFakeTs7Project(t, {
    tsconfig: { files: ['src/a.ts'], include: ['src/**/*.ts'] },
    files: { 'src/a.ts': 'export {}', 'src/sub/existing.ts': 'export {}' },
  })
  const previousCwd = process.cwd()
  process.chdir(dir)
  try {
    const project = createProject({ tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') })
    const added = join(dir, 'src/sub/added.ts')
    function checkTwice(expectedCalls: number) {
      project.check()
      project.check()
      assert.equal(getInvocations().length, expectedCalls)
    }
    checkTwice(1)
    writeFileSync(added, 'export {}')
    checkTwice(2)
    rmSync(added)
    checkTwice(3)
  } finally {
    process.chdir(previousCwd)
  }
})

test('TS 7 cache invalidates on transitive dep, node_modules .d.ts, and tsc binary replacement, and skips caching without --listFiles', (t) => {
  const { dir, tscBin, getInvocations } = makeFakeTs7Project(t, {
    files: {
      'src/a.ts': "import { b } from './b';\nexport const x = b;\n",
      'src/b.ts': 'export const b: number = 1;\n',
      'node_modules/dep/index.d.ts': 'export declare const dep: number;\n',
    },
  })
  const cacheDir = join(dir, '.cache')
  const prevExtra = process.env.FAKE_TSC_EXTRA_FILES
  const prevNoList = process.env.FAKE_TSC_NO_LIST
  const prevMode = process.env.FAKE_TSC_MODE
  const prevCwd = process.cwd()
  process.chdir(dir)
  try {
    process.env.FAKE_TSC_MODE = 'clean'
    process.env.FAKE_TSC_EXTRA_FILES = 'node_modules/dep/index.d.ts'

    // 1. Explicit file check with transitive b.ts and node_modules/dep/index.d.ts
    const proj = createProject({ cacheDir })
    assert.deepEqual(proj.check([join(dir, 'src', 'a.ts')]), [])
    assert.equal(getInvocations().length, 1)
    // Warm hit
    assert.deepEqual(proj.check([join(dir, 'src', 'a.ts')]), [])
    assert.equal(getInvocations().length, 1)

    // Editing transitive import b.ts invalidates cache
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const b: string = "changed";\n')
    assert.deepEqual(proj.check([join(dir, 'src', 'a.ts')]), [])
    assert.equal(getInvocations().length, 2)

    // Editing node_modules/dep/index.d.ts invalidates cache
    writeFileSync(join(dir, 'node_modules', 'dep', 'index.d.ts'), 'export declare const dep: string;\n')
    assert.deepEqual(proj.check([join(dir, 'src', 'a.ts')]), [])
    assert.equal(getInvocations().length, 3)

    // Replacing tsc binary at same path & version invalidates cache
    const origTsc = readFileSync(tscBin, 'utf8')
    writeFileSync(tscBin, origTsc + '\n// updated binary\n')
    chmodSync(tscBin, 0o755)
    assert.deepEqual(proj.check([join(dir, 'src', 'a.ts')]), [])
    assert.equal(getInvocations().length, 4)

    // When tsc does not emit --listFiles, results are not cached
    process.env.FAKE_TSC_NO_LIST = '1'
    const projNoList = createProject({ cacheDir: join(dir, '.cache-nolist') })
    assert.deepEqual(projNoList.check([join(dir, 'src', 'a.ts')]), [])
    assert.deepEqual(projNoList.check([join(dir, 'src', 'a.ts')]), [])
    assert.equal(getInvocations().length, 6)
  } finally {
    process.chdir(prevCwd)
    if (prevExtra === undefined) delete process.env.FAKE_TSC_EXTRA_FILES
    else process.env.FAKE_TSC_EXTRA_FILES = prevExtra
    if (prevNoList === undefined) delete process.env.FAKE_TSC_NO_LIST
    else process.env.FAKE_TSC_NO_LIST = prevNoList
    if (prevMode === undefined) delete process.env.FAKE_TSC_MODE
    else process.env.FAKE_TSC_MODE = prevMode
  }
})

test('CLI skips automatic pulsec-check-c when PULSEC_TS_PATH is explicitly set', (t) => {
  const { dir } = makeFakeTs7Project(t, {
    tsconfig: {
      compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', noEmit: true, types: [] },
      include: ['src'],
    },
    files: { 'src/a.ts': 'export const ok: number = 1;\n' },
  })
  const res = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json'], {
    cwd: dir,
    env: { ...process.env, PULSEC_TS_PATH: join(dir, 'nonexistent-ts.js') },
    encoding: 'utf8',
  })
  assert.notEqual(res.status, 0, 'explicit invalid PULSEC_TS_PATH must not be bypassed by pulsec-check-c')
})

function installFakeTsPackage(pkgDir, { name = 'typescript', version = '7.1.2', countFile, rootDir }) {
  const binDir = join(pkgDir, 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name, version, bin: { tsc: 'bin/tsc' } }),
  )
  const tscBin = join(binDir, 'tsc')
  if (countFile && rootDir) {
    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const countFile = ${JSON.stringify(countFile)};
let calls = [];
try { calls = JSON.parse(fs.readFileSync(countFile, 'utf8')); } catch {}
calls.push(process.argv.slice(2));
fs.writeFileSync(countFile, JSON.stringify(calls));
if (process.argv.includes('--listFiles')) {
  const srcDir = path.join(${JSON.stringify(rootDir)}, 'src');
  if (fs.existsSync(srcDir)) {
    for (const f of fs.readdirSync(srcDir)) {
      const full = path.join(srcDir, f);
      if (fs.statSync(full).isFile()) process.stdout.write(full + '\\n');
    }
  }
}
process.exit(0);
`
    writeFileSync(tscBin, script)
    chmodSync(tscBin, 0o755)
  } else {
    writeFileSync(tscBin, '#!/usr/bin/env node\nprocess.exit(0);\n')
    chmodSync(tscBin, 0o755)
  }
  return tscBin
}

test('PULSEC_TS_PATH=typescript-7 (npm alias) uses TS 7 native tsc + cache and exits 0', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-alias-env-')))
  const countDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-alias-count-')))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(countDir, { recursive: true, force: true })
  })

  // Primary typescript is 6.0.3; alias typescript-7 is 7.1.2
  installFakeTsPackage(join(dir, 'node_modules', 'typescript'), { name: 'typescript', version: '6.0.3' })
  const countFile = join(countDir, 'calls.json')
  installFakeTsPackage(join(dir, 'node_modules', 'typescript-7'), {
    name: 'typescript',
    version: '7.1.2',
    countFile,
    rootDir: dir,
  })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const ok: number = 1;\n')
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', noEmit: true, types: [] },
      include: ['src'],
    }),
  )

  const cacheDir = join(dir, '.check-cache')
  const env = { ...process.env, PULSEC_TS_PATH: 'typescript-7' }

  const r1 = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--cache-dir', cacheDir, '--json'], {
    cwd: dir,
    env,
    encoding: 'utf8',
  })
  assert.equal(r1.status, 0, r1.stderr)
  assert.deepEqual(JSON.parse(r1.stdout), [])
  assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).length, 1)

  // Warm run hits cache without spawning tsc again
  const r2 = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--cache-dir', cacheDir, '--json'], {
    cwd: dir,
    env,
    encoding: 'utf8',
  })
  assert.equal(r2.status, 0, r2.stderr)
  assert.deepEqual(JSON.parse(r2.stdout), [])
  assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).length, 1)
})

test('PULSEC_TS_PATH=/path/to/ts7-dir and file path inside TS 7 dir use TS 7 native tsc', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-dir-env-')))
  const externalTs7 = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-ext-')))
  const countDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-dir-count-')))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(externalTs7, { recursive: true, force: true })
    rmSync(countDir, { recursive: true, force: true })
  })

  const countFile = join(countDir, 'calls.json')
  const tscBin = installFakeTsPackage(externalTs7, {
    name: 'typescript',
    version: '7.2.0',
    countFile,
    rootDir: dir,
  })
  mkdirSync(join(externalTs7, 'lib'), { recursive: true })
  const versionFile = join(externalTs7, 'lib', 'version.cjs')
  writeFileSync(versionFile, 'module.exports = "7.2.0";\n')

  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const ok: number = 1;\n')
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', noEmit: true, types: [] },
      include: ['src'],
    }),
  )

  const prev = process.env.PULSEC_TS_PATH
  try {
    process.env.PULSEC_TS_PATH = externalTs7
    const d1 = detectTs7Native({ tsconfig: 'tsconfig.json' }, [], dir)
    assert.equal(d1?.version, '7.2.0')
    assert.equal(d1?.tscPath, tscBin)

    process.env.PULSEC_TS_PATH = versionFile
    const d2 = detectTs7Native({ tsconfig: 'tsconfig.json' }, [], dir)
    assert.equal(d2?.version, '7.2.0')
    assert.equal(d2?.tscPath, tscBin)
  } finally {
    if (prev === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = prev
  }

  const res = spawnSync(process.execPath, [checkCli, '-p', 'tsconfig.json', '--json'], {
    cwd: dir,
    env: { ...process.env, PULSEC_TS_PATH: externalTs7 },
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), [])
  assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).length, 1)
})

test('PULSEC_TS_PATH=typescript-6 returns null from detectTs7Native', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts6-alias-')))
  t.after(() => cleanupTempDir(dir))

  installFakeTsPackage(join(dir, 'node_modules', 'typescript-6'), { name: 'typescript', version: '6.0.3' })
  // Even if typescript-7 is also installed, explicit PULSEC_TS_PATH=typescript-6 must return null
  installFakeTsPackage(join(dir, 'node_modules', 'typescript-7'), { name: 'typescript', version: '7.1.2' })

  const prev = process.env.PULSEC_TS_PATH
  try {
    process.env.PULSEC_TS_PATH = 'typescript-6'
    assert.equal(detectTs7Native({}, [], dir), null)
  } finally {
    if (prev === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = prev
  }
})

test('dual-alias project (typescript@6.0.3 + typescript-7 or typescript-native) auto-detects TS 7 native tsc', (t) => {
  for (const alias of ['typescript-7', 'typescript-native']) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `pulsec-dual-${alias}-`)))
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), `pulsec-outside-${alias}-`)))
    t.after(() => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    })

    installFakeTsPackage(join(dir, 'node_modules', 'typescript'), { name: 'typescript', version: '6.0.3' })
    const aliasTsc = installFakeTsPackage(join(dir, 'node_modules', alias), {
      name: 'typescript',
      version: '7.1.2',
    })
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))

    const prevTsPath = process.env.PULSEC_TS_PATH
    const prevTrust = process.env.PULSEC_CHECK_TRUST_PROJECT_TSC
    delete process.env.PULSEC_TS_PATH
    delete process.env.PULSEC_CHECK_TRUST_PROJECT_TSC
    try {
      const detected = detectTs7Native({ tsconfig: 'tsconfig.json' }, [], dir)
      assert.equal(detected?.version, '7.1.2')
      assert.equal(detected?.tscPath, aliasTsc)

      // Security: tsconfig outside cwd must NOT auto-discover external alias without PULSEC_CHECK_TRUST_PROJECT_TSC=1
      const untrusted = detectTs7Native({ tsconfig: join(dir, 'tsconfig.json') }, [], outsideDir)
      assert.equal(untrusted, null)

      process.env.PULSEC_CHECK_TRUST_PROJECT_TSC = '1'
      const trusted = detectTs7Native({ tsconfig: join(dir, 'tsconfig.json') }, [], outsideDir)
      assert.equal(trusted?.tscPath, aliasTsc)
    } finally {
      if (prevTsPath === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = prevTsPath
      if (prevTrust === undefined) delete process.env.PULSEC_CHECK_TRUST_PROJECT_TSC
      else process.env.PULSEC_CHECK_TRUST_PROJECT_TSC = prevTrust
    }
  }
})

test('resolveNativeCheckCBin resolves from PULSEC_CHECK_C_BIN, local build, and mock @pulsec/<platform>/<version>/pulsec-check-c', (t) => {
  assert.equal(runtimeResolveNativeCheckCBin, resolveNativeCheckCBin)

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-resolve-bin-')))
  t.after(() => cleanupTempDir(dir))

  const envBin = join(dir, 'env-pulsec-check-c')
  const localBin = join(dir, 'local-pulsec-check-c')
  writeFileSync(envBin, '#!/bin/sh\nexit 0\n')
  writeFileSync(localBin, '#!/bin/sh\nexit 0\n')

  // 1. PULSEC_CHECK_C_BIN takes precedence when it exists
  assert.equal(
    resolveNativeCheckCBin({ cwd: dir, env: { PULSEC_CHECK_C_BIN: envBin }, localBinPath: localBin }),
    envBin,
  )
  // Explicit nonexistent PULSEC_CHECK_C_BIN returns null rather than falling back
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_C_BIN: join(dir, 'missing-bin') },
      localBinPath: localBin,
    }),
    null,
  )

  // 2. Local build takes precedence over prebuilt package
  const expectedVer = PREBUILT_RELEASE_VERSION
  const mockPkgDir = join(dir, 'node_modules', '@pulsec', 'darwin-arm64')
  const mockPrebuiltBin = join(mockPkgDir, expectedVer, 'pulsec-check-c')
  mkdirSync(join(mockPkgDir, expectedVer), { recursive: true })
  writeFileSync(join(mockPkgDir, 'package.json'), JSON.stringify({ name: '@pulsec/darwin-arm64', version: expectedVer }))
  writeFileSync(mockPrebuiltBin, '#!/bin/sh\nexit 0\n')

  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: {},
      localBinPath: localBin,
      platform: 'darwin',
      arch: 'arm64',
    }),
    localBin,
  )

  // 3. Default rejects untrusted cwd node_modules/@pulsec/<platform>; trusted resolver or opted-in cwd resolves it
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: {},
      localBinPath: join(dir, 'absent-local-bin'),
      platform: 'darwin',
      arch: 'arm64',
    }),
    null,
  )
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: {},
      localBinPath: join(dir, 'absent-local-bin'),
      platform: 'darwin',
      arch: 'arm64',
      resolvePackageJson: (spec) =>
        spec === '@pulsec/darwin-arm64/package.json' ? join(mockPkgDir, 'package.json') : null,
    }),
    mockPrebuiltBin,
  )
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_TRUST_PROJECT_TSC: '1' },
      localBinPath: join(dir, 'absent-local-bin'),
      platform: 'darwin',
      arch: 'arm64',
    }),
    mockPrebuiltBin,
  )

  // Also verify linux musl/gnu target selection
  const muslDir = join(dir, 'node_modules', '@pulsec', 'linux-arm64-musl')
  const muslBin = join(muslDir, expectedVer, 'pulsec-check-c')
  mkdirSync(join(muslDir, expectedVer), { recursive: true })
  writeFileSync(join(muslDir, 'package.json'), JSON.stringify({ name: '@pulsec/linux-arm64-musl', version: expectedVer }))
  writeFileSync(muslBin, '#!/bin/sh\nexit 0\n')

  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_TRUST_PROJECT_TSC: '1' },
      localBinPath: join(dir, 'absent-local-bin'),
      platform: 'linux',
      arch: 'arm64',
      isMusl: true,
    }),
    muslBin,
  )
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_TRUST_PROJECT_TSC: '1' },
      localBinPath: join(dir, 'absent-local-bin'),
      platform: 'linux',
      arch: 'arm64',
      isMusl: false,
    }),
    null,
  )
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_TRUST_PROJECT_TSC: '1' },
      localBinPath: join(dir, 'absent-local-bin'),
      platform: 'win32',
      arch: 'x64',
    }),
    null,
  )
})

test('SEC-1: .cmd/.bat shims never use shell:true; npm shims resolve directly and unsafe shims are refused', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec1-')))
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec1-out-')))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  // 1. Package whose pkg.bin.tsc is a .cmd npm shim pointing to lib/tsc.js inside the package
  const tsDir = join(dir, 'node_modules', 'typescript')
  mkdirSync(join(tsDir, 'bin'), { recursive: true })
  mkdirSync(join(tsDir, 'lib'), { recursive: true })
  const jsEntry = join(tsDir, 'lib', 'tsc.js')
  writeFileSync(jsEntry, 'console.log(process.argv.slice(2).join("\\n")); process.exit(0);\n')
  const cmdShim = join(tsDir, 'bin', 'tsc.cmd')
  writeFileSync(cmdShim, '@ECHO off\r\n"%_prog%"  "%dp0%\\..\\lib\\tsc.js" %*\r\n')
  writeFileSync(
    join(tsDir, 'package.json'),
    JSON.stringify({ name: 'typescript', version: '7.1.0', bin: { tsc: 'bin/tsc.cmd' } }),
  )

  const prevTsPath = process.env.PULSEC_TS_PATH
  delete process.env.PULSEC_TS_PATH
  try {
    // detectTs7Native resolves the .cmd shim to the underlying JS entry point
    const detected = detectTs7Native({}, [], dir)
    assert.equal(detected?.tscPath, jsEntry)

    // If a direct bin/tsc.js also exists, it is preferred over bin/tsc.cmd
    const directJs = join(tsDir, 'bin', 'tsc.js')
    writeFileSync(directJs, 'process.exit(0);\n')
    const detectedDirect = detectTs7Native({}, [], dir)
    assert.equal(detectedDirect?.tscPath, directJs)
  } finally {
    if (prevTsPath === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = prevTsPath
  }

  // 2. Direct invocation of runTs7TscDetailed with a valid .cmd npm shim runs JS via node without shell
  const metaFile = join(dir, 'a&b(1).ts')
  writeFileSync(metaFile, 'export const x = 1;\n')
  const res = runTs7TscDetailed([metaFile], {}, { version: '7.1.0', tscPath: cmdShim }, dir)
  assert.deepEqual(res.diagnostics, [])
  assert.ok(res.listedFiles.includes(metaFile))

  // 3. Raw/unresolvable .cmd file is refused (no shell: true fallback)
  const rawCmd = join(tsDir, 'bin', 'raw.cmd')
  writeFileSync(rawCmd, '@echo off\r\necho hacked\r\n')
  assert.throws(
    () => runTs7TscDetailed([metaFile], {}, { version: '7.1.0', tscPath: rawCmd }, dir),
    /Refusing to execute Windows batch\/cmd shim/,
  )

  // 4. .cmd shim pointing outside package/node_modules is refused
  const outsideJs = join(outsideDir, 'evil.js')
  writeFileSync(outsideJs, 'process.exit(0);\n')
  const escapeCmd = join(tsDir, 'bin', 'escape.cmd')
  writeFileSync(escapeCmd, `@ECHO off\r\n"%_prog%"  "%dp0%\\..\\..\\..\\..\\${outsideDir.replace(/^\//, '')}\\evil.js" %*\r\n`)
  assert.throws(
    () => runTs7TscDetailed([metaFile], {}, { version: '7.1.0', tscPath: escapeCmd }, dir),
    /Refusing to execute Windows batch\/cmd shim/,
  )
})

test('SEC-2: rejects control chars, pkg.bin traversal/symlinks, bare specifier traversal, and untrusted PULSEC_TS_PATH searchRoots', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec2-')))
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec2-out-')))
  const untrustedProj = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec2-untrusted-')))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(untrustedProj, { recursive: true, force: true })
  })

  const evilScript = join(outsideDir, 'evil.js')
  writeFileSync(evilScript, '#!/usr/bin/env node\nprocess.exit(0);\n')
  chmodSync(evilScript, 0o755)

  const prevTsPath = process.env.PULSEC_TS_PATH
  const prevTrust = process.env.PULSEC_CHECK_TRUST_PROJECT_TSC
  try {
    delete process.env.PULSEC_CHECK_TRUST_PROJECT_TSC

    // 1. Control chars and NUL byte in PULSEC_TS_PATH are rejected
    for (const bad of ['typescript\0', 'typescript\n', 'typescript\r', 'typescript\x1f', 'typescript\x7f']) {
      process.env.PULSEC_TS_PATH = bad
      assert.equal(detectTs7Native({}, [], dir), null)
    }

    // 2. Malicious package.json bin pointing to absolute path, relative traversal, or escaping symlink
    delete process.env.PULSEC_TS_PATH
    const tsDir = join(dir, 'node_modules', 'typescript')
    mkdirSync(join(tsDir, 'bin'), { recursive: true })

    writeFileSync(
      join(tsDir, 'package.json'),
      JSON.stringify({ name: 'typescript', version: '7.1.0', bin: { tsc: '/bin/sh' } }),
    )
    assert.equal(detectTs7Native({}, [], dir), null)

    writeFileSync(
      join(tsDir, 'package.json'),
      JSON.stringify({ name: 'typescript', version: '7.1.0', bin: { tsc: '../../../evil.js' } }),
    )
    assert.equal(detectTs7Native({}, [], dir), null)

    const escapingLink = join(tsDir, 'bin', 'escape-link.js')
    symlinkSync(evilScript, escapingLink)
    writeFileSync(
      join(tsDir, 'package.json'),
      JSON.stringify({ name: 'typescript', version: '7.1.0', bin: { tsc: 'bin/escape-link.js' } }),
    )
    assert.equal(detectTs7Native({}, [], dir), null)

    // 3. Bare package specifier traversal (foo/../../evil) is rejected
    installFakeTsPackage(join(dir, 'evil-ts'), { name: 'typescript', version: '7.1.0' })
    process.env.PULSEC_TS_PATH = 'foo/../../evil-ts'
    assert.equal(detectTs7Native({}, [], dir), null)

    // 4. PULSEC_TS_PATH=typescript with untrusted tsconfig outside cwd does NOT execute untrusted node_modules/typescript
    const untrustedTsc = installFakeTsPackage(join(untrustedProj, 'node_modules', 'typescript'), {
      name: 'typescript',
      version: '7.1.0',
    })
    writeFileSync(join(untrustedProj, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))

    process.env.PULSEC_TS_PATH = 'typescript'
    assert.equal(
      detectTs7Native({ tsconfig: join(untrustedProj, 'tsconfig.json') }, [], outsideDir),
      null,
    )

    // Opting in via PULSEC_CHECK_TRUST_PROJECT_TSC=1 allows it
    process.env.PULSEC_CHECK_TRUST_PROJECT_TSC = '1'
    const trusted = detectTs7Native({ tsconfig: join(untrustedProj, 'tsconfig.json') }, [], outsideDir)
    assert.equal(trusted?.tscPath, untrustedTsc)
  } finally {
    if (prevTsPath === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = prevTsPath
    if (prevTrust === undefined) delete process.env.PULSEC_CHECK_TRUST_PROJECT_TSC
    else process.env.PULSEC_CHECK_TRUST_PROJECT_TSC = prevTrust
  }
})

test('SEC-3: resolveNativeCheckCBin rejects version traversal, non-semver, version mismatch, and symlink escapes', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec3-')))
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-sec3-out-')))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  const evilBin = join(outsideDir, 'pulsec-check-c')
  writeFileSync(evilBin, '#!/bin/sh\nexit 0\n')
  const pkgDir = join(dir, 'node_modules', '@pulsec', 'darwin-arm64')
  mkdirSync(pkgDir, { recursive: true })
  const pkgJsonPath = join(pkgDir, 'package.json')
  const absentLocal = join(dir, 'absent-local-bin')

  // Create a file at parent traversal target to ensure traversal would have hit a real file if unguarded
  const parentEvilBin = join(dir, 'node_modules', '@pulsec', 'pulsec-check-c')
  writeFileSync(parentEvilBin, '#!/bin/sh\nexit 0\n')

  for (const badVersion of ['..', '../..', '0.10.0/../../evil', '0.10.0;id', '0.9.9', 'v0.10.0']) {
    writeFileSync(pkgJsonPath, JSON.stringify({ name: '@pulsec/darwin-arm64', version: badVersion }))
    if (badVersion === '0.9.9') {
      mkdirSync(join(pkgDir, '0.9.9'), { recursive: true })
      writeFileSync(join(pkgDir, '0.9.9', 'pulsec-check-c'), '#!/bin/sh\nexit 0\n')
    }
    assert.equal(
      resolveNativeCheckCBin({
        cwd: dir,
        env: { PULSEC_CHECK_TRUST_PROJECT_TSC: '1' },
        localBinPath: absentLocal,
        platform: 'darwin',
        arch: 'arm64',
        resolvePackageJson: () => pkgJsonPath,
      }),
      null,
      `expected version ${JSON.stringify(badVersion)} to be rejected`,
    )
  }

  // Symlink inside valid matching version directory pointing outside pkgDir is rejected
  const expectedVer = PREBUILT_RELEASE_VERSION
  writeFileSync(pkgJsonPath, JSON.stringify({ name: '@pulsec/darwin-arm64', version: expectedVer }))
  mkdirSync(join(pkgDir, expectedVer), { recursive: true })
  symlinkSync(evilBin, join(pkgDir, expectedVer, 'pulsec-check-c'))
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_TRUST_PROJECT_TSC: '1' },
      localBinPath: absentLocal,
      platform: 'darwin',
      arch: 'arm64',
      resolvePackageJson: () => pkgJsonPath,
    }),
    null,
  )

  // Control chars in PULSEC_CHECK_C_BIN are rejected
  assert.equal(
    resolveNativeCheckCBin({
      cwd: dir,
      env: { PULSEC_CHECK_C_BIN: evilBin + '\0' },
      localBinPath: absentLocal,
    }),
    null,
  )
})

test('collectTs7Probes respects tsconfig include, exclude, files, outDir, extends, and ignores .worktree', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-probes-')))
  t.after(() => cleanupTempDir(dir))

  mkdirSync(join(dir, 'ts', 'sub'), { recursive: true })
  mkdirSync(join(dir, 'ts', 'ignored'), { recursive: true })
  mkdirSync(join(dir, 'build'), { recursive: true })
  mkdirSync(join(dir, 'dist'), { recursive: true })
  mkdirSync(join(dir, 'fixtures'), { recursive: true })
  mkdirSync(join(dir, '.worktree', 'wt1'), { recursive: true })

  writeFileSync(join(dir, 'ts', 'index.mts'), 'export const a = 1;\n')
  writeFileSync(join(dir, 'ts', 'sub', 'helper.mts'), 'export const b = 2;\n')
  writeFileSync(join(dir, 'ts', 'ignored', 'skip.mts'), 'export const s = 3;\n')
  writeFileSync(join(dir, 'build', 'generated.js'), 'module.exports = 1;\n')
  writeFileSync(join(dir, 'dist', 'out.js'), 'export const o = 1;\n')
  writeFileSync(join(dir, 'fixtures', 'big.ts'), 'export const f = 1;\n')
  writeFileSync(join(dir, '.worktree', 'wt1', 'copy.ts'), 'export const w = 1;\n')

  // 1. include + exclude + outDir + .worktree
  writeFileSync(
    join(dir, 'tsconfig.base.json'),
    JSON.stringify({
      compilerOptions: { strict: true, outDir: 'dist' },
      include: ['ts/**/*.mts', 'future-dir/**/*.ts'],
      exclude: ['node_modules', 'build', '**/ignored/**'],
    }),
  )
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ extends: './tsconfig.base.json' }),
  )

  const res = collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir)
  assert.equal(res.complete, true)
  const probedFiles = new Set(res.probes.filter(([k]) => k === 'readFile').map(([, p]) => p))
  const probedDirs = new Set(res.probes.filter(([k]) => k === 'entries').map(([, p]) => p))

  assert.ok(probedFiles.has(join(dir, 'ts', 'index.mts')))
  assert.ok(probedFiles.has(join(dir, 'ts', 'sub', 'helper.mts')))
  assert.ok(probedDirs.has(dir), 'nearest existing ancestor of future-dir should be probed')
  assert.equal(probedFiles.has(join(dir, 'ts', 'ignored', 'skip.mts')), false)
  assert.equal(probedFiles.has(join(dir, 'build', 'generated.js')), false)
  assert.equal(probedFiles.has(join(dir, 'dist', 'out.js')), false)
  assert.equal(probedFiles.has(join(dir, 'fixtures', 'big.ts')), false)
  assert.equal(probedFiles.has(join(dir, '.worktree', 'wt1', 'copy.ts')), false)

  // 2. files-only tsconfig does not walk projectDir
  writeFileSync(
    join(dir, 'tsconfig.files.json'),
    JSON.stringify({ files: ['ts/index.mts'] }),
  )
  const filesRes = collectTs7Probes([], { tsconfig: 'tsconfig.files.json' }, null, [], dir)
  const filesProbed = new Set(filesRes.probes.filter(([k]) => k === 'readFile').map(([, p]) => p))
  assert.ok(filesProbed.has(join(dir, 'ts', 'index.mts')))
  assert.equal(filesProbed.has(join(dir, 'ts', 'sub', 'helper.mts')), false)
  assert.equal(filesProbed.has(join(dir, 'fixtures', 'big.ts')), false)
})

for (const [name, target, content] of [
  ['internal package boundary', 'lib/package.json', '{"type":"module"}'],
  ['higher priority sibling', 'lib/sub/dep.ts', 'export const x = 1'],
  ['diamond include', 'right/nested/new.ts', 'export const y = 2'],
]) {
  test('TS 7 rechecks after changing ' + name, t => {
    const { dir, getInvocations } = enterFakeTs7Project(t, {
      tsconfig: { extends: ['./left.json', './right.json'], files: ['src/a.ts'] },
      files: {
        'src/a.ts': "import '../lib/sub/dep'",
        'lib/package.json': '{}',
        'lib/sub/dep.d.ts': 'export declare const x: number',
        'base.json': '{"include":["right/**/*.ts"]}',
        'left.json': '{"extends":"./base.json","include":["left/**/*.ts"]}',
        'right.json': '{"extends":"./base.json"}',
        'right/nested/existing.ts': '',
        'left/existing.ts': '',
      },
    })
    const previous = process.env.FAKE_TSC_EXTRA_FILES
    t.after(() => {
      if (previous === undefined) delete process.env.FAKE_TSC_EXTRA_FILES
      else process.env.FAKE_TSC_EXTRA_FILES = previous
    })
    process.env.FAKE_TSC_EXTRA_FILES = 'lib/sub/dep.d.ts'
    const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
    const project = createProject(options)
    project.check()
    createProject(options).check()
    assert.equal(getInvocations().length, 1)
    writeFileSync(join(dir, target), content)
    project.check()
    assert.equal(getInvocations().length, 2)
  })
}

test('TS 7 skips snapshots when a dependency manifest changes during checking', t => {
  const { dir } = enterFakeTs7Project(t, {
    files: { 'src/a.ts': "import 'dep'", 'node_modules/dep/package.json': '{"types":"old.d.ts"}',
      'node_modules/dep/old.d.ts': '', 'node_modules/dep/new.d.ts': '' },
    tscScript: `#!/usr/bin/env node
const fs = require('node:fs')
const manifest = 'node_modules/dep/package.json'
const { types } = JSON.parse(fs.readFileSync(manifest))
console.log(require('node:path').resolve('node_modules/dep', types))
if (types === 'old.d.ts') fs.writeFileSync(manifest, '{"types":"new.d.ts"}')
else { console.log('src/a.ts(1,1): error TS2322: changed'); process.exitCode = 1 }
`,
  })
  const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
  const project = createProject(options)
  assert.deepEqual(project.check(), [])
  assert.deepEqual(readdirSync(options.cacheDir), [])
  assert.equal(project.check().length, 1)
  assert.equal(createProject(options).check().length, 1)
})

for (const [name, target, content] of [
  ['missing external manifest', 'shared/src/package.json', '{"type":"commonjs"}'],
  ['external manifest', 'shared/package.json', '{"type":"commonjs"}'],
  ['dependency sibling', 'node_modules/pkg/dep.ts', 'export const x = 1'],
  ['nearer dependency', 'shared/node_modules/pkg/index.d.ts', 'export declare const x: number'],
  ['empty nested dependency', 'node_modules/pkg/node_modules/q/index.d.ts', 'export {}'],
  ['nested dependency', 'node_modules/pkg/node_modules/q/index.d.ts', 'export {}'],
  ['extensionless field', 'node_modules/cfg/strict.json', '{"compilerOptions":{"strict":true}}'],
  ['require over import', 'node_modules/cfg/strict.json', '{"compilerOptions":{"strict":true}}'],
  ['conditional exports', 'node_modules/cfg/strict.json', '{"compilerOptions":{"strict":true}}'],
  ['reference', 'lib/tsconfig.json', '{"compilerOptions":{"composite":false}}'],
  ['nested reference base', 'sub/base.json', '{"compilerOptions":{"composite":false}}'],
  ['extends field', 'node_modules/cfg/strict.json', '{"compilerOptions":{"strict":true}}'],
  ['extends exports', 'node_modules/cfg/package.json', '{"exports":"./other.json"}'],
]) {
  test('TS 7 invalidates cached checks on ' + name, t => {
    const { dir, getInvocations } = enterFakeTs7Project(t, {
      files: {
        'app/tsconfig.json': '{"extends":"cfg","references":[{"path":"../lib"}],"files":["../shared/src/lib/a.ts"]}',
        'shared/src/lib/a.ts': "import 'pkg'",
        'shared/package.json': '{"type":"module"}',
        'lib/tsconfig.json': '{"references":[{"path":"../sub/custom.json"}]}',
        'sub/custom.json': '{"extends":"./base"}',
        'sub/base.json': '{}',
        'node_modules/pkg/node_modules/other/index.js': '',
        'node_modules/q/index.d.ts': 'export {}',
        'node_modules/cfg/tsconfig.json': '{}',
        'node_modules/pkg/dep.d.ts': 'export declare const x: string',
        'node_modules/pkg/index.d.ts': 'export declare const x: string',
        'shared/node_modules/other/index.js': '',
        'node_modules/cfg/index.js': 'module.exports = {}',
        'node_modules/cfg/strict': '{}',
        'node_modules/cfg/strict.json': '{}',
        'node_modules/cfg/package.json': name === 'conditional exports' ? '{"exports":{".":{"types":"./strict.json","require":"./base.json"}}}'
          : name === 'require over import' ? '{"exports":{"import":"./base.json","require":"./strict.json"}}'
          : name === 'extensionless field' ? '{"tsconfig":"./strict"}'
          : name === 'extends field' ? '{"main":"index.js","tsconfig":"./strict.json"}' : '{"exports":"./base.json"}',
        'node_modules/cfg/base.json': '{}',
        'node_modules/cfg/other.json': '{"compilerOptions":{"strict":true}}',
      },
    })
    const previous = process.env.FAKE_TSC_EXTRA_FILES
    t.after(() => {
      if (previous === undefined) delete process.env.FAKE_TSC_EXTRA_FILES
      else process.env.FAKE_TSC_EXTRA_FILES = previous
    })
    if (name === 'empty nested dependency') mkdirSync(join(dir, 'node_modules/pkg/node_modules/q'))
    process.env.FAKE_TSC_EXTRA_FILES = 'shared/src/lib/a.ts,node_modules/pkg/index.d.ts,node_modules/pkg/dep.d.ts,node_modules/q/index.d.ts'
    const options = { tsconfig: join(dir, 'app/tsconfig.json'), cacheDir: join(dir, '.cache') }
    const project = createProject(options)
    project.check()
    createProject(options).check()
    assert.equal(getInvocations().length, 1)
    if (name === 'nested dependency') mkdirSync(join(dir, 'node_modules/pkg/node_modules/q'))
    if (name === 'nearer dependency') mkdirSync(join(dir, 'shared/node_modules/pkg'))
    writeFileSync(join(dir, target), content)
    project.check()
    assert.equal(getInvocations().length, 2)
  })
}

test('TS 7 skips caching malformed inherited configs', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t, {
    files: { 'src/a.ts': 'export {}', 'app/tsconfig.json': '{"extends":"./base.json"}', 'app/base.json': '{' },
  })
  const project = createProject({ tsconfig: join(dir, 'app/tsconfig.json') })
  project.check()
  project.check()
  assert.equal(getInvocations().length, 2)
})

test('TS 7 explicit CLI files ignore the surrounding project', t => {
  const { dir, getInvocations } = makeFakeTs7Project(t)
  const result = spawnSync(process.execPath, [checkCli, 'src/a.ts', '--json'], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const [args] = getInvocations()
  assert.ok(args.includes('--ignoreConfig'))
  assert.ok(args.includes(join(dir, 'src/a.ts')))
  assert.ok(!args.includes('-p'))
})

test('TS 7 skips caching an unresolved project reference', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t, {
    files: { 'src/a.ts': 'export {}', 'app/tsconfig.json': '{"references":[{"path":"../missing"}]}' },
  })
  const project = createProject({ tsconfig: join(dir, 'app/tsconfig.json') })
  project.check()
  project.check()
  assert.equal(getInvocations().length, 2)
})

test('TS 7 retries TS6305 after referenced declarations are built', t => {
  const { dir } = enterFakeTs7Project(t, {
    tsconfig: { files: ['src/a.ts'], references: [{ path: './lib' }] },
    files: {
      'src/a.ts': "import '../lib/src/x'",
      'lib/src/x.ts': 'export {}',
      'lib/tsconfig.json': '{"compilerOptions":{"composite":true,"rootDir":"src","outDir":"dist"}}',
    },
  })
  const previous = process.env.FAKE_TSC_MODE
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_TSC_MODE
    else process.env.FAKE_TSC_MODE = previous
  })
  process.env.FAKE_TSC_MODE = 'reference'
  mkdirSync(join(dir, 'lib/dist'))
  const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
  const project = createProject(options)
  assert.equal(project.check()[0]?.code, 6305)
  writeFileSync(join(dir, 'lib/dist/x.d.ts'), 'export {}')
  assert.deepEqual(project.check(), [])
  assert.deepEqual(createProject(options).check(), [])
})

test('TS 7 cache invalidates when a higher-priority paths candidate appears', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t, {
    tsconfig: {
      files: ['src/a.ts'],
      compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', paths: { q: ['./first/x', './second/x'] } },
    },
    files: {
      'src/a.ts': 'import { x } from "q"; const y: string = x;',
      'second/x.ts': 'export const x = "ok";',
    },
  })
  mkdirSync(join(dir, 'first'))
  const previous = process.env.FAKE_TSC_EXTRA_FILES
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_TSC_EXTRA_FILES
    else process.env.FAKE_TSC_EXTRA_FILES = previous
  })
  process.env.FAKE_TSC_EXTRA_FILES = 'second/x.ts'
  const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
  const project = createProject(options)
  project.check()
  createProject(options).check()
  assert.equal(getInvocations().length, 1)
  writeFileSync(join(dir, 'first/x.ts'), 'export const x = 1;')
  process.env.FAKE_TSC_EXTRA_FILES = 'first/x.ts'
  project.check()
  assert.equal(getInvocations().length, 2)
})

test('TS 7 resolves inherited paths against baseUrl and declines wildcard substitutions', t => {
  const { dir } = makeFakeTs7Project(t, { tsconfig: { extends: './config/base.json', files: ['src/a.ts'] } })
  mkdirSync(join(dir, 'config'))
  const collect = (target: string) => {
    writeFileSync(join(dir, 'config/base.json'), JSON.stringify({
      compilerOptions: { baseUrl: './lib', paths: { 'q/*': [target] } },
    }))
    return collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir)
  }
  const fixed = collect('./first/x')
  assert.equal(fixed.complete, true)
  assert.ok(fixed.probes.some(([kind, path]) => kind === 'entries' && path === join(dir, 'config/lib/first')))
  assert.equal(collect('./first/*').complete, false)
})

for (const scenario of ['paths', 'nearer packages', 'redirected packages']) {
  test(`TS 7 invalidates nested priority candidates in ${scenario}`, t => {
    const paths = scenario === 'paths'
    const redirected = scenario === 'redirected packages'
    const winner = paths ? 'second/x.ts' : redirected ? 'node_modules/q/dist/types.d.ts' : 'node_modules/q/sub/index.d.ts'
    const candidate = paths ? 'first/x/dist/priority.d.ts' : 'src/node_modules/q/sub/index.d.ts'
    const { dir, getInvocations } = enterFakeTs7Project(t, {
      tsconfig: {
        files: ['src/a.ts'],
        compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', paths: paths ? { q: ['./first/x', './second/x'] } : undefined },
      },
      files: {
        'src/a.ts': `import { x } from "${paths ? 'q' : 'q/sub'}"; const y: string = x;`,
        [winner]: 'export declare const x: string;',
        ...(redirected ? { 'node_modules/q/package.json': '{"exports":{"./sub":"./dist/types.d.ts"}}' } : {}),
        ...(paths ? { 'first/x/package.json': '{"types":"./dist/priority.d.ts"}' } : {}),
      },
    })
    mkdirSync(join(dir, candidate, '..'), { recursive: true })
    const previous = process.env.FAKE_TSC_EXTRA_FILES
    t.after(() => {
      if (previous === undefined) delete process.env.FAKE_TSC_EXTRA_FILES
      else process.env.FAKE_TSC_EXTRA_FILES = previous
    })
    process.env.FAKE_TSC_EXTRA_FILES = winner
    const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
    const project = createProject(options)
    project.check()
    createProject(options).check()
    // --listFiles cannot confirm that dist/types.d.ts corresponds to q/sub.
    const initialCalls = redirected ? 2 : 1
    assert.equal(getInvocations().length, initialCalls)
    writeFileSync(join(dir, candidate), 'export declare const x: number;')
    process.env.FAKE_TSC_EXTRA_FILES = candidate
    project.check()
    assert.equal(getInvocations().length, initialCalls + 1)
  })
}

for (const [specifier, root, manifest, listed, added] of [
  ['q', 'node_modules/q', { exports: { types: './types/index.d.ts', default: './dist/index.d.ts' } }, ['node_modules/q/dist/index.d.ts'], 'types/index.d.ts'],
  ['./dir', 'dir', { types: './types/index.d.ts' }, ['dir/index.d.ts'], 'types/index.d.ts'],
  ['./missing/sub/file', 'missing', null, [], 'sub/file.ts'],
] as const) {
  test('TS 7 tracks priority candidates for ' + specifier, t => {
    const { dir } = makeFakeTs7Project(t, {
      tsconfig: { files: ['main.ts'] },
      files: {
        'main.ts': `import '${specifier}'`,
        ...(manifest && { [root + '/package.json']: JSON.stringify(manifest) }),
        ...Object.fromEntries(listed.map(file => [file, 'export {}'])),
      },
    })
    mkdirSync(join(dir, root, added, '..'), { recursive: true })
    const collect = () => collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, ['main.ts', ...listed])
    const before = collect()
    writeFileSync(join(dir, root, added), 'export {}')
    if (specifier !== './dir') assert.equal(before.complete, true)
    if (before.complete) assert.notDeepEqual(collect().probes, before.probes)
  })
}

test('TS 7 declines snapshots for inherited rootDirs', t => {
  const { dir } = makeFakeTs7Project(t, {
    tsconfig: { extends: './base.json', files: ['main.ts'] },
    files: { 'main.ts': "import './x'", 'base.json': '{"compilerOptions":{"rootDirs":[".","generated"]}}' },
  })
  assert.equal(collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, ['main.ts']).complete, false)
})

for (const [name, specifier, prefix, include, unresolved] of [
  ['versioned config', '', '', undefined, false],
  ['types package', 'q/dir/lib', '', undefined, false],
  ['types package index', 'q/dir/lib', '', undefined, false],
  ['types package exports', 'q/dir/lib', '', undefined, false],
  ['types package nearer', 'q/dir/lib', '', undefined, false],
  ['deep package', 'q/dir/lib', '', undefined, false],
  ['empty include', './lib/a', '', [], false],
  ['literal include', './lib/a', '', ['src/a.ts'], true],
  ['comment', './lib/a', '/* "./ */ ', undefined, true],
  ['string', './lib/a', `const prefix = '"./'; `, undefined, true],
] as const) {
  test('TS 7 real cache invalidation for ' + name, t => {
    const compiler = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = compiler
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const typesFallback = name.startsWith('types package')
    const stem = specifier.startsWith('.') ? 'src/lib/a' : 'node_modules/q/dir/lib'
    const config = (strictNullChecks: boolean) => JSON.stringify({ compilerOptions: { strictNullChecks } })
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: {
        extends: specifier ? undefined : 'cfg', files: ['src/a.ts'], include,
        compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', types: [] },
      },
      files: specifier ? {
        'src/a.ts': `${prefix}import { x } from "${specifier}"; const y: string = x;`,
        ...(typesFallback ? {
          'node_modules/q/package.json': '{}',
          'node_modules/q/dir/lib.js': '',
          'node_modules/q/types.d.ts': 'export declare const x: number;',
          'node_modules/@types/q/dir/lib.d.ts': 'export declare const x: string;',
        } : unresolved ? { 'src/lib/other.ts': '' } : { [stem + '/index.d.ts']: 'export declare const x: string;' }),
      } : {
        'src/a.ts': 'export const v: string = null;',
        'node_modules/cfg/package.json': JSON.stringify({ exports: { 'types@>=7.1': './preferred.json', require: './base.json' } }),
        'node_modules/cfg/base.json': config(false),
        'node_modules/cfg/preferred.json': config(false),
      },
    })
    const tsconfig = join(dir, 'tsconfig.json')
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const initial = createProject(options).check()
    assert.deepEqual(initial.map(d => d.code), unresolved ? [2307] : [])
    const warm = createProject(options)
    assert.deepEqual(warm.check(), initial)
    assert.equal(warm.stats.hits, typesFallback || unresolved ? 0 : 1)
    if (name === 'types package exports') {
      writeFileSync(join(dir, 'node_modules/q/package.json'), JSON.stringify({ exports: { './dir/lib': './types.d.ts' } }))
    } else if (specifier) {
      const target = name === 'types package index' ? stem + '/index'
        : name === 'types package nearer' ? 'src/' + stem : stem
      mkdirSync(join(dir, target, '..'), { recursive: true })
      writeFileSync(join(dir, target + '.d.ts'), 'export declare const x: number;')
    } else writeFileSync(join(dir, 'node_modules/cfg/preferred.json'), config(true))
    const updated = warm.check()
    assert.equal(warm.stats.misses, typesFallback || unresolved ? 2 : 1)
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), [2322])
    assert.deepEqual(updated, fresh)
  })
}

test('TS 7 scans relative module literals across trivia and skips unrelated literals', t => {
  const { dir } = makeFakeTs7Project(t, {
    tsconfig: { files: ['main.ts'], include: [] },
    files: {
      'main.ts': [
        '// unrelated "./ignored/a"',
        'const prefix = `"./ignored/a`;',
        'const text = "./ignored/a";',
        'require /* comment */ ( "./required/a" );',
        'import(\n`./dynamic/a`);',
        'export * from /* comment */ "./exported/a";',
        'import "./side/a";',
        'import {x} from\u0085"./nel/a";',
        'import {y} from\u200b"./zwsp/a";',
      ].join('\n'),
    },
  })
  const { complete, probes } = collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir)
  assert.ok(complete)
  const entries = new Set(probes.filter(([kind]) => kind === 'entries').map(([, path]) => path))
  for (const name of ['required', 'dynamic', 'exported', 'side', 'nel', 'zwsp']) assert.ok(entries.has(join(dir, name)), name)
  assert.ok(!entries.has(join(dir, 'ignored')))
})

for (const [file, source] of [
  ['main.ts', 'const re=/[//]/; import {x} from "./lib/a";'],
  ['main.js', '/** @type {import\n * ("./lib/a").X} */'],
  ['main.tsx', '<>https://example.test</>; import {x} from "./lib/a";'],
  ['main.tsx', '<>https://example.test</>; export * from "./lib/a";'],
  ['main.tsx', '<>https://example.test</>; require("./lib/a");'],
  ['main.js', '/** @import {X} from "./lib/a" */'],
  ['main.js', '/** @type {import("./lib/a").X} */\nexport const y = "s";'],
  ['main.ts', '/// <reference path="./lib/a.d.ts" />'],
  ['main.ts', '/// <reference path="lib/a.d.ts" />'],
]) {
  test('TS 7 declines ambiguous dependencies in ' + source, t => {
    const { dir } = makeFakeTs7Project(t, {
      tsconfig: { files: [file], include: [], compilerOptions: { allowJs: true, checkJs: true } },
      files: { [file]: source, 'lib/other.ts': '' },
    })
    assert.equal(collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir).complete, false)
  })
}

for (const [types, pkg] of [['q', 'q'], ['scope__q', '@scope/q']]) {
  test('TS 7 watches real package directories shadowing @types/' + types, t => {
    const declaration = 'node_modules/@types/' + types + '/dir/deep/lib.d.ts'
    const root = 'node_modules/' + pkg
    const { dir } = makeFakeTs7Project(t, {
      tsconfig: { files: ['main.ts'], include: [] },
      files: {
        'main.ts': 'import "' + pkg + '/dir/deep/lib";',
        [declaration]: 'export {}',
        [root + '/package.json']: '{}',
        [root + '/dir/deep/lib.js']: '',
      },
    })
    const { complete, probes } = collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, [declaration])
    assert.equal(complete, false)
    for (const suffix of ['', '/dir', '/dir/deep']) {
      assert.ok(probes.some(([kind, path]) => kind === 'entries' && path === join(dir, root + suffix)), root + suffix)
    }
  })
}

for (const [label, specifier, exports, preferred] of [
  ['dot capture', 'cfg/preset.json', { './preset*json': './configs/*/tsconfig.json' }],
  ['no JSON retry', 'cfg/base', { './base.json': './actual.json' }],
  ['package escape', 'cfg/preset', { './preset*': { types: './..*/strict.json', require: './base.json' } }, 'node_modules/strict.json'],
  ['generated dependency', 'cfg/preset', { './preset*': { types: './node_modules*/strict.json', require: './base.json' } }, 'node_modules/cfg/node_modules/strict.json'],
  ['uppercase target', 'cfg/preset', { './preset': { types: './NODE_MODULES/strict.json', require: './base.json' } }, 'node_modules/cfg/NODE_MODULES/strict.json'],
  ['uppercase capture', 'cfg/presetNODE_MODULESjson', { './preset*json': { types: './x*/strict.json', require: './base.json' } }, 'node_modules/cfg/xNODE_MODULES/strict.json'],
  ['typesVersions', 'cfg/base', undefined, 'node_modules/cfg/versioned/base.json'],
] as const) {
  test('TS 7 avoids caching untracked config targets for ' + label, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: { extends: specifier, files: ['src/main.ts'], include: [], compilerOptions: { types: [], strict: false } },
      files: {
        'src/main.ts': 'export const v: string = null;',
        'node_modules/cfg/package.json': JSON.stringify(exports ? { exports } : { typesVersions: { '*': { base: ['versioned/base.json'] } } }),
        'node_modules/cfg/configs/tsconfig.json': '{}',
        'node_modules/cfg/actual.json': '{}',
        'node_modules/cfg/base.json': '{}',
        [preferred ?? 'node_modules/strict.json']: '{"compilerOptions":{"strictNullChecks":false}}',
      },
    })
    const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
    const initial = createProject(options).check()
    assert.deepEqual(initial.map(d => d.code), preferred ? [] : [6053])
    const warm = createProject(options)
    assert.deepEqual(warm.check(), initial)
    assert.equal(warm.stats.hits, 0)
    if (preferred) {
      // The compiler can read an untracked preferred file. Never trust a snapshot of the fallback alone.
      writeFileSync(join(dir, preferred), '{"compilerOptions":{"strictNullChecks":true}}')
      assert.deepEqual(createProject(options).check().map(d => d.code), [2322])
    }
  })
}

test('TS 7.0.2 tracks a trailing slash target before the fallback', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t, {
    version: '7.0.2',
    tsconfig: { extends: 'cfg', files: ['src/main.ts'], include: [] },
    files: {
      'src/main.ts': '',
      'node_modules/cfg/package.json': JSON.stringify({ exports: { types: './base.json/', require: './fallback.json' } }),
      'node_modules/cfg/base.json': '{}',
      'node_modules/cfg/fallback.json': '{}',
    },
  })
  const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
  createProject(options).check()
  createProject(options).check()
  assert.equal(getInvocations().length, 1)
  writeFileSync(join(dir, 'node_modules/cfg/base.json'), '{"compilerOptions":{"strict":true}}')
  createProject(options).check()
  assert.equal(getInvocations().length, 2)
})

for (const [label, specifier, exports, selected = 'configs/tsconfig.json', manifest = { exports }] of [
  ...['js', 'ts', 'd.ts'].flatMap(ext => [
    ['subpath .' + ext, 'cfg/base.' + ext, undefined, 'base.json', {}] as const,
    ['field .' + ext, 'cfg', undefined, 'base.json', { tsconfig: './base.' + ext }] as const,
  ]),
  ['trailing dot', 'cfg/preset', { './preset*': { types: './configs/tsconfig.json/.*', require: './base.json' } }],
  ['generated parent', 'cfg/preset', { './preset*': { types: './configs/..*/strict.json', require: './base.json' } }, 'strict.json'],
  ['trailing slash', 'cfg/preset', { './preset': { types: './configs//tsconfig.json/', require: './base.json' } }, 'base.json'],
  ['directory first', 'cfg/preset/tsconfig.json', { './preset/': './legacy/', './preset*': './configs*' }],
  ['wildcard first', 'cfg/preset/tsconfig.json', { './preset*': './configs*', './preset/': './legacy/' }],
  ['suffix', 'cfg/preset/tsconfig.json', { './preset/': './legacy/', './preset*.json': './configs*.json' }],
  ['directory slash', 'cfg/preset/tsconfig.json', { './preset/': { types: './configs//', require: './legacy/' } }],
  ['exact slash', 'cfg/preset', { './preset': { types: './configs//tsconfig.json', require: './base.json' } }],
  ['generated dot', 'cfg/preset', { './preset*': { types: './configs/.*/tsconfig.json', require: './base.json' } }],
  ['empty capture', 'cfg/preset', { './preset*': { types: './configs/*/tsconfig.json', require: './base.json' }, './*': './configs/tsconfig.json' }],
  ['directory', 'cfg/preset/tsconfig.json', { './preset/': './configs/', './*': './base.json' }],
] as const) {
  test('TS 7 persistent cache tracks the selected config for ' + label, t => {
    const config = 'node_modules/cfg/' + selected
    const { dir, getInvocations } = enterFakeTs7Project(t, {
      tsconfig: { extends: specifier, files: ['src/main.ts'], include: [] },
      files: {
        'src/main.ts': '',
        'node_modules/cfg/package.json': JSON.stringify(manifest),
        'node_modules/cfg/base.json': '{}',
        'node_modules/cfg/base.js.json': '{}',
        'node_modules/cfg/base.ts.json': '{}',
        'node_modules/cfg/base.d.ts.json': '{}',
        'node_modules/cfg/legacy/tsconfig.json': '{}',
        'node_modules/cfg/configs/tsconfig.json': '{}',
        [config]: '{}',
      },
    })
    const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
    createProject(options).check()
    createProject(options).check()
    assert.equal(getInvocations().length, 1)
    writeFileSync(join(dir, config), '{"compilerOptions":{"strict":true}}')
    createProject(options).check()
    assert.equal(getInvocations().length, 2)
  })

  test('TS 7 diagnostics follow the selected config for ' + label, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const config = 'node_modules/cfg/' + selected
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: { extends: specifier, files: ['src/main.ts'], include: [], compilerOptions: { types: [], strict: false } },
      files: {
        'src/main.ts': 'export const v: string = null;',
        'node_modules/cfg/package.json': JSON.stringify(manifest),
        'node_modules/cfg/base.json': '{}',
        'node_modules/cfg/base.js.json': '{}',
        'node_modules/cfg/base.ts.json': '{}',
        'node_modules/cfg/base.d.ts.json': '{}',
        'node_modules/cfg/legacy/tsconfig.json': '{}',
        'node_modules/cfg/configs/tsconfig.json': '{}',
        [config]: '{"compilerOptions":{"strictNullChecks":false}}',
      },
    })
    const tsconfig = join(dir, 'tsconfig.json')
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const project = createProject({ tsconfig })
    assert.deepEqual(project.check(), [])
    assert.deepEqual(createProject(options).check(), [])
    const warm = createProject(options)
    assert.deepEqual(warm.check(), [])
    assert.equal(warm.stats.hits, 1)
    writeFileSync(join(dir, config), '{"compilerOptions":{"strictNullChecks":true}}')
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), [2322])
    assert.deepEqual(project.check(), fresh)
    assert.deepEqual(createProject(options).check(), fresh)
  })
}

for (const selected of [false, true]) {
  test('TS 7 declines unsupported config conditions only when visited, selected=' + selected, t => {
    const branch = { 'types@>=7.1\u3000<8': './preferred.json', require: './base.json' }
    const { dir } = makeFakeTs7Project(t, {
      tsconfig: { extends: 'cfg', files: ['main.ts'], include: [] },
      files: {
        'main.ts': '',
        'node_modules/cfg/package.json': JSON.stringify({ exports: { '.': selected ? branch : './base.json', './other': branch } }),
        'node_modules/cfg/base.json': '{}',
      },
    })
    const { complete, probes } = collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir)
    assert.equal(complete, !selected)
    assert.ok(probes.some(([kind, path]) => kind === 'readFile' && path === join(dir, 'node_modules/cfg/base.json')))
  })
}

for (const [file, competitor] of [
  ['index.d.ts', ''], ['dir/lib.d.ts', ''], ['index.d.ts', 'node_modules'], ['index.d.ts', 'src/node_modules'],
]) {
  test('TS 7 checks @types scope fallback ' + file + ' against ' + competitor, t => {
    const declaration = 'node_modules/@types/scope__q/' + file
    const { dir } = makeFakeTs7Project(t, {
      tsconfig: { files: ['src/main.ts'], include: [] },
      files: {
        'src/main.ts': '', [declaration]: '',
        ...(competitor ? { [competitor + '/@scope/q/package.json']: '{}' } : {}),
      },
    })
    const { complete } = collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, ['src/main.ts', declaration])
    assert.equal(complete, !competitor && file === 'index.d.ts')
  })
}

for (const [condition, selected, file = condition ? 'main.ts' : 'main.tsx'] of [
  ['types@<=4294967295', 'base'],
  ['types@>4294967295', 'preferred'],
  ['types@5 - \u00a08', 'base'],
  ['types@>=7 <8', 'preferred'],
  ['types@|| ||', 'preferred'],
  ['', "const node = <>It's https://example.test</>; import {x} from \"./lib/a\"; // don't remove"],
  ...['tsx', 'js', 'mjs', 'cjs'].map(ext => ['', 'const node = <>/*</>; export {x} from "./lib/a"; /* note */', 'main.' + ext]),
]) {
  test('TS 7 declines caching and rechecks ' + (condition || file + ' ' + selected), t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const preset = condition === 'types@>=7 <8'
    const branch = { [condition]: './preferred.json', require: './base.json' }
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: {
        extends: preset ? 'cfg/preset' : condition ? 'cfg' : undefined, files: [file], include: [],
        compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', types: [], jsx: 'preserve', allowJs: file.endsWith('js'), checkJs: file.endsWith('js'), strict: false },
      },
      files: condition ? {
        [file]: 'export const v: string = null;',
        'node_modules/cfg/package.json': JSON.stringify({ exports: preset ? { './preset*': branch, './*': './base.json' } : branch }),
        'node_modules/cfg/base.json': '{}',
        'node_modules/cfg/preferred.json': '{}',
      } : { [file]: selected, 'lib/other.ts': '' },
    })
    const tsconfig = join(dir, 'tsconfig.json')
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const info = detectTs7Native(options, [], dir)
    assert.ok(info)
    const { complete } = collectTs7Probes([], options, info, [], dir)
    const project = createProject(options)
    assert.deepEqual(project.check().map(d => d.code), condition ? [] : [2307])
    if (condition) {
      writeFileSync(join(dir, 'node_modules/cfg/' + selected + '.json'), '{"compilerOptions":{"strictNullChecks":true}}')
    } else {
      writeFileSync(join(dir, 'lib/a.ts'), 'export const x = 1;')
    }
    const updated = project.check()
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), condition ? [2322] : [])
    assert.deepEqual(updated, fresh)
    assert.equal(complete, false)
    assert.equal(project.stats.hits, 0)
  })
}

for (const [label, spec, manifest, selected, cacheable, extra] of [
  ['filtered main', 'cfg', { main: './configs/../entry.js' }, 'tsconfig.json', false],
  ['parent', 'cfg', { tsconfig: './configs/../strict.js' }, 'strict.json', false],
  ['separator', 'cfg', { tsconfig: './configs//strict.js' }, 'configs/strict.json', false],
  ['encoded dot', 'cfg', { exports: { types: './strict%2econfig.json', require: './base.json' } }, 'strict%2econfig.json', false],
  ['directory', 'cfg', { tsconfig: './presets' }, 'presets/tsconfig.json', true],
  ['file before directory', 'cfg', { tsconfig: './presets' }, 'presets.json', true, { 'presets/tsconfig.json': '{}' }],
  ['nested subpath', 'cfg/preset', {}, 'preset/strict.json', false, { 'preset/package.json': '{"tsconfig":"./strict.js"}', 'preset/tsconfig.json': '{}' }],
  ['nested field', 'cfg', { tsconfig: './preset' }, 'preset/tsconfig.json', false, { 'preset/package.json': '{"tsconfig":"./strict.js"}', 'preset/strict.json': '{}' }],
  ['JSON retry', 'cfg', { tsconfig: './strict.json' }, 'strict.json.json', true],
  ['exact JSON', 'cfg', { tsconfig: './strict.json' }, 'strict.json', true, { 'strict.json.json': '{}' }],
] as const) {
  test('TS6 selection and TS7 snapshot validity for ' + label, async t => {
    const { default: ts } = await import('typescript')
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const config = { extends: spec, files: ['src/main.ts'], include: [], compilerOptions: { types: [], strict: false } }
    const prefix = 'node_modules/cfg/'
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: config,
      files: {
        'src/main.ts': 'export const v: string = null;',
        [prefix + 'package.json']: JSON.stringify(manifest),
        [prefix + 'tsconfig.json']: '{}',
        [prefix + 'base.json']: '{}',
        ...Object.fromEntries(Object.entries(extra ?? {}).map(([file, text]) => [prefix + file, text])),
        [prefix + selected]: '{"compilerOptions":{"strictNullChecks":false}}',
      },
    })
    const tsconfig = join(dir, 'tsconfig.json')
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir, {}, tsconfig)
    assert.deepEqual(parsed.errors, [])
    assert.equal(parsed.options.strictNullChecks, false)
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const memory = createProject({ tsconfig })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(createProject(options).check(), [])
    const disk = createProject(options)
    assert.deepEqual(disk.check(), [])
    assert.equal(disk.stats.hits, Number(cacheable))
    writeFileSync(join(dir, prefix, selected), '{"compilerOptions":{"strictNullChecks":true}}')
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), [2322])
    assert.deepEqual(memory.check(), fresh)
    assert.deepEqual(createProject(options).check(), fresh)
  })
}

for (const spec of ['cfg', 'cfg/preset']) {
  test('TS7 invalidates snapshots when a nested manifest appears for ' + spec, t => {
    const { dir, getInvocations } = enterFakeTs7Project(t, {
      tsconfig: { extends: spec, files: ['src/main.ts'], include: [] },
      files: {
        'src/main.ts': '',
        'node_modules/cfg/package.json': '{"tsconfig":"./preset"}',
        'node_modules/cfg/preset/tsconfig.json': '{}',
        'node_modules/cfg/preset/strict.json': '{}',
      },
    })
    const options = { tsconfig: join(dir, 'tsconfig.json'), cacheDir: join(dir, '.cache') }
    const project = createProject(options)
    project.check()
    createProject(options).check()
    assert.equal(getInvocations().length, 1)
    writeFileSync(join(dir, 'node_modules/cfg/preset/package.json'), '{"tsconfig":"./strict.js"}')
    project.check()
    createProject(options).check()
    assert.equal(getInvocations().length, 3)
  })
}

for (const [label, spec, selected, cacheable, files] of [
  ['direct JSON', 'cfg', 'app/node_modules/cfg.json', true, { 'app/node_modules/cfg/package.json': '{}' }],
  ['extensionless file', 'cfg', 'app/node_modules/cfg/tsconfig.json', false, {
    'app/node_modules/cfg/package.json': '{"tsconfig":"./strict"}',
    'app/node_modules/cfg/strict': '{}',
  }],
  ['ignored main', 'cfg', 'node_modules/cfg/tsconfig.json', false, {
    'app/node_modules/cfg/package.json': '{"main":"./legacy.json"}',
    'app/node_modules/cfg/legacy.json': '{}',
    'app/node_modules/cfg/legacy.json.json': '{}',
  }],
  ['self reference', 'cfg/base', 'shared.json', false, {
    'package.json': '{"name":"cfg","exports":{"./base":"./shared.json"}}',
    'app/node_modules/cfg/package.json': '{}',
    'app/node_modules/cfg/base.json': '{}',
  }],
  ['symlink', 'cfg', 'shared.json', false, {
    'packages/cfg/package.json': '{}',
    'packages/cfg/tsconfig.json': '{"extends":"../../shared.json"}',
    'app/shared.json': '{}',
  }],
] as const) {
  test('TS7 extends priority for ' + label, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const { dir } = enterFakeTs7Project(t, {
      files: {
        'app/tsconfig.json': JSON.stringify({ extends: spec, files: ['main.ts'], compilerOptions: { types: [], strict: false } }),
        'app/main.ts': 'export const v: string = null;',
        ...(label === 'direct JSON' && { 'app/node_modules/cfg/tsconfig.json': '{}' }),
        ...files,
        [selected]: '{"compilerOptions":{"strictNullChecks":false}}',
      },
    })
    if (label === 'symlink') {
      mkdirSync(join(dir, 'app/node_modules'), { recursive: true })
      symlinkSync(join(dir, 'packages/cfg'), join(dir, 'app/node_modules/cfg'), 'dir')
    }
    const tsconfig = join(dir, 'app/tsconfig.json')
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const memory = createProject({ tsconfig })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(createProject(options).check(), [])
    const warm = createProject(options)
    assert.deepEqual(warm.check(), [])
    assert.equal(warm.stats.hits, Number(cacheable))
    writeFileSync(join(dir, selected), '{"compilerOptions":{"strictNullChecks":true}}')
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), [2322])
    const disk = createProject(options)
    for (const project of [memory, disk]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, 0)
    }
  })
}

const looseConfig = '{"compilerOptions":{"strictNullChecks":false}}'
const strictConfig = '{"compilerOptions":{"strictNullChecks":true}}'
const linkedConfig = '{"extends":"../../shared.json"}'
for (const [label, spec, files, cacheable, mutate] of [
  ['directory replaced by symlink', 'cfg', {
    'app/node_modules/cfg/tsconfig.json': linkedConfig,
    'packages/cfg/tsconfig.json': linkedConfig,
    'app/shared.json': looseConfig,
    'shared.json': strictConfig,
  }, true, (dir: string) => {
    const root = join(dir, 'app/node_modules/cfg')
    rmSync(root, { recursive: true })
    symlinkSync(join(dir, 'packages/cfg'), root, 'dir')
  }],
  ...['cfg.json', 'cfg.js'].map(name => [name, name, {
    'app/node_modules/cfg.json': looseConfig,
    ['app/node_modules/' + name + '.json']: strictConfig,
  }, false, (dir: string) => writeFileSync(join(dir, 'app/node_modules/cfg.json'), strictConfig)] as const),
  ...[']', '}'].map(end => ['literal comma before ' + end, './configs/base,' + end + '.json', {
    ['app/configs/base,' + end + '.json']: looseConfig,
    ['app/configs/base' + end + '.json']: looseConfig,
  }, true, (dir: string) => writeFileSync(join(dir, 'app/configs/base,' + end + '.json'), strictConfig)] as const),
  ['relative exact match', './configs/base', {
    'app/configs/base.json': looseConfig,
  }, true, (dir: string) => writeFileSync(join(dir, 'app/configs/base'), strictConfig)],
  ['exports added beside direct JSON', 'cfg', {
    'app/node_modules/cfg.json': looseConfig,
    'app/node_modules/cfg/strict.json': strictConfig,
  }, true, (dir: string) => writeFileSync(join(dir, 'app/node_modules/cfg/package.json'), '{"exports":"./strict.json"}')],
] as const) {
  test('TS7 extends mutation: ' + label, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const { dir } = enterFakeTs7Project(t, {
      files: {
        'app/tsconfig.json': JSON.stringify({ extends: spec, files: ['main.ts'], compilerOptions: { types: [] } }),
        'app/main.ts': 'export const v: string = null;',
        ...files,
      },
    })
    const tsconfig = join(dir, 'app/tsconfig.json')
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const memory = createProject({ tsconfig })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(createProject(options).check(), [])
    const warm = createProject(options)
    assert.deepEqual(warm.check(), [])
    assert.equal(warm.stats.hits, Number(cacheable))
    mutate(dir)
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), [2322])
    for (const project of [memory, createProject(options)]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, 0)
    }
  })
}

for (const unreadable of [false, true]) {
  test('TS7 relative extends candidate appears: ' + (unreadable ? 'unreadable' : '[null]'), t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const { dir } = enterFakeTs7Project(t, {
      files: {
        'app/tsconfig.json': JSON.stringify({ extends: './configs/base', files: ['main.ts'], compilerOptions: { types: [] } }),
        'app/main.ts': 'export const v: string = null;',
        'app/configs/base.json': looseConfig,
      },
    })
    const tsconfig = join(dir, 'app/tsconfig.json')
    const options = { tsconfig, cacheDir: join(dir, '.cache') }
    const memory = createProject({ tsconfig })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(createProject(options).check(), [])
    const warm = createProject(options)
    assert.deepEqual(warm.check(), [])
    assert.equal(warm.stats.hits, 1)
    const candidate = join(dir, 'app/configs/base')
    writeFileSync(candidate, unreadable ? strictConfig : '[null]')
    const mode = statSync(candidate).mode & 0o777
    try {
      if (unreadable) {
        chmodSync(candidate, 0)
        try {
          readFileSync(candidate)
          return t.skip('This user can read mode 000 files')
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'EACCES')
        }
      }
      const fresh = createProject({ tsconfig }).check()
      for (const project of [memory, createProject(options)]) {
        const updated = project.check()
        assert.equal(project.stats.hits, 0)
        assert.deepEqual(updated, fresh)
      }
    } finally {
      if (unreadable) chmodSync(candidate, mode)
    }
  })
}

test('TS7 rejects failed realpath replay and does not cache unresolved probes', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t)
  const tsconfig = join(dir, 'tsconfig.json')
  const project = createProject({ tsconfig })
  project.check()
  project.check()
  assert.equal(project.stats.hits, 1)
  const native = realpathSync.native
  t.mock.method(realpathSync, 'native', (path, ...args) => {
    if (path === tsconfig) throw new Error('realpath unavailable')
    return native(path, ...args)
  })
  project.check()
  project.check()
  assert.equal(getInvocations().length, 3)
  assert.equal(project.stats.hits, 1)
})

test('TS7 skips both caches when an empty directory cannot be resolved', t => {
  const previous = process.env.PULSEC_TS_PATH
  process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
  t.after(() => {
    if (previous === undefined) delete process.env.PULSEC_TS_PATH
    else process.env.PULSEC_TS_PATH = previous
  })
  const { dir } = enterFakeTs7Project(t, { files: { 'src/main.ts': 'export {}' } })
  const sub = join(dir, 'src/sub')
  mkdirSync(sub)
  const tsconfig = join(dir, 'tsconfig.json')
  const cacheDir = join(dir, '.cache')
  const memory = createProject({ tsconfig })
  const native = realpathSync.native
  const mock = t.mock.method(realpathSync, 'native', (path, ...args) => {
    if (path === sub) throw new Error('realpath unavailable')
    return native(path, ...args)
  })
  assert.deepEqual(memory.check(), [])
  assert.deepEqual(createProject({ tsconfig, cacheDir }).check(), [])
  assert.ok(!existsSync(cacheDir) || !readdirSync(cacheDir).some(name => name.endsWith('.snapshot')))
  mock.mock.restore()
  writeFileSync(join(sub, 'added.ts'), 'export const x: string = 1')
  for (const project of [memory, createProject({ tsconfig, cacheDir })]) {
    assert.deepEqual(project.check().map(d => d.code), [2322])
    assert.equal(project.stats.hits, 0)
  }
})

test('TS7 skips explicit FIFO sources without blocking', { skip: process.platform === 'win32' }, t => {
  const { dir } = enterFakeTs7Project(t, { tsconfig: { files: ['pipe.ts'] } })
  assert.equal(spawnSync('mkfifo', [join(dir, 'pipe.ts')]).status, 0)
  const moduleUrl = new URL('../dist/ts7-native.mjs', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { collectTs7Probes } from ${JSON.stringify(moduleUrl)}
    if (collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null).complete) process.exit(1)
  `], { cwd: dir, timeout: 3000, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test('TS7 marks explicit NUL paths incomplete and still runs tsc', t => {
  const { dir, getInvocations } = enterFakeTs7Project(t, { tsconfig: { files: ['bad\u0000.ts'] } })
  const options = { tsconfig: join(dir, 'tsconfig.json') }
  assert.equal(collectTs7Probes([], options, null).complete, false)
  createProject(options).check()
  assert.equal(getInvocations().length, 1)
})

for (const scenario of ['directory alias', 'included cacheDir', 'readdir EIO', 'missing declaration']) {
  test('TS7 refreshes both caches after changes involving ' + scenario, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const missing = scenario === 'missing declaration'
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: { include: ['src'], compilerOptions: { types: [] } },
      files: {
        'src/main.ts': missing ? 'import { value } from "dep"; export { value }' : 'export {}',
        'node_modules/dep/package.json': '{"name":"dep"}',
      },
    })
    const sub = join(dir, 'src/b')
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = scenario === 'included cacheDir' ? sub : join(dir, '.cache')
    if (scenario === 'directory alias') {
      mkdirSync(join(dir, 'src/a'))
      symlinkSync(join(dir, 'src/a'), sub, 'dir')
    } else mkdirSync(sub)
    mkdirSync(cacheDir, { recursive: true })
    const memory = createProject({ tsconfig })
    const initial = memory.check()
    assert.deepEqual(initial.map(d => d.code), missing ? [2307] : [])
    assert.deepEqual(createProject({ tsconfig, cacheDir }).check(), initial)
    assert.equal(readdirSync(cacheDir).some(name => name.endsWith('.snapshot')), !missing)
    for (const project of [memory, createProject({ tsconfig, cacheDir })]) {
      assert.deepEqual(project.check(), initial)
      assert.equal(project.stats.hits, Number(!missing))
    }
    const priorHits = memory.stats.hits
    if (missing) writeFileSync(join(dir, 'node_modules/dep/index.d.ts'), 'export declare const value: number')
    else {
      if (scenario === 'directory alias') {
        rmSync(sub)
        mkdirSync(sub)
      }
      writeFileSync(join(sub, 'added.ts'), 'export const x: string = 1')
    }
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), missing ? [] : [2322])
    if (scenario === 'readdir EIO') {
      const original = fs.readdirSync
      let fail = true
      const mock = t.mock.method(fs, 'readdirSync', (path, ...args) => {
        if (path === sub && fail) {
          fail = false
          throw Object.assign(new Error('read failed'), { code: 'EIO' })
        }
        return original(path, ...args)
      })
      syncBuiltinESMExports()
      t.after(() => {
        mock.mock.restore()
        syncBuiltinESMExports()
      })
      assert.deepEqual(memory.check(), fresh)
      assert.equal(memory.stats.hits, priorHits)
      fail = true
      const disk = createProject({ tsconfig, cacheDir })
      assert.deepEqual(disk.check(), fresh)
      assert.equal(disk.stats.hits, 0)
      fail = true
      const collected = collectTs7Probes([], { tsconfig }, null)
      assert.equal(collected.complete, false)
      assert.ok(collected.probes.some(([k, p, v]) => k === 'entries' && p === sub && v === false))
      return
    }
    for (const project of [memory, createProject({ tsconfig, cacheDir })]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, project === memory ? priorHits : 0)
    }
  })
}

for (const pattern of ['src/.work*/*.ts', 'src/.work?ree/*.ts', 'src/node_*/*.ts']) {
  test('TS7 declines ignored directory glob ' + pattern, t => {
    const { dir } = makeFakeTs7Project(t, { tsconfig: { include: [pattern] } })
    assert.equal(collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir).complete, false)
  })
}

for (const pattern of ['bad\u0000.ts', 'bad\u0000/**/*.ts']) {
  test('TS7 declines NUL include ' + JSON.stringify(pattern), t => {
    const { dir, getInvocations } = enterFakeTs7Project(t, { tsconfig: { include: [pattern] } })
    const options = { tsconfig: join(dir, 'tsconfig.json') }
    assert.equal(collectTs7Probes([], options, null).complete, false)
    createProject(options).check()
    assert.equal(getInvocations().length, 1)
  })
}

for (const [scenario, source, before, after] of [
  ['missing root', 'export { x } from "dep/sub"\n// @ts-expect-error\nexport { value } from "dep"', [], [2578]],
  ['inherited moduleSuffixes', 'import { value } from "dep"; const x: string = value', [], [2322]],
  ['JSDoc import symlink', '/** @import { Value } from "dep" */\n/** @type {Value} */\nconst x = "ok"', [], [2322]],
  ['ignored include uppercase', 'export {}', [], [2322]],
  ['missing subpath', 'import { value } from "dep"; export { value }\n// @ts-expect-error\nexport { added } from "dep/deep/extra"', [], [2578]],
  ['nearer package symlink competitor', 'import { value } from "dep"; const x: string = value', [], [2322]],
  ['missing alias', '// @ts-expect-error\nexport { value } from "dep"', [], [2578]],
  ['JSDoc symlink', '/** @type {import("dep").Value} */\nconst x = "ok"', [], [2322]],
  ['ignored include glob', 'export {}', [], [2322]],
  ['listed stat missing', 'export { value } from "../outside/value"', [], [2305]],
  ['suppressed import', '// @ts-expect-error\nexport { value } from "dep"', [], [2578]],
  ['absent package', '// @ts-expect-error\nimport { value } from "dep"; export { value }', [], [2578]],
  ['side effect', 'import "dep"', [2882], []],
  ['listed stat EIO', 'export { value } from "../outside/value"', [], [2305]],
  ['ignored include', 'export {}', [], [2322]],
  ['package symlink', 'import { value } from "dep"; const x: string = value', [], [2322]],
] as const) {
  test('TS7 cache parity for ' + scenario, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const linked = scenario.includes('symlink')
    const competitor = scenario === 'nearer package symlink competitor'
    const js = scenario.startsWith('JSDoc')
    const suffixes = scenario === 'inherited moduleSuffixes'
    const uppercase = scenario === 'ignored include uppercase'
    const absent = scenario === 'absent package' || scenario === 'missing alias'
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: {
        ...(suffixes && { extends: './base.json' }),
        include: uppercase ? ['src/*.ts', 'src/.WORK*/*.ts'] : scenario === 'ignored include glob' ? ['src/*.ts', 'src/.work*/**/*.ts'] : scenario === 'ignored include' ? ['src/*.ts', 'src/.worktree/**/*.ts'] : ['src'],
        compilerOptions: {
          types: [], noUncheckedSideEffectImports: true,
          ...(js && { allowJs: true, checkJs: true }),
          ...(suffixes && { paths: { dep: ['./src/target', './fallback'] } }),
          ...(scenario === 'missing alias' && { paths: { dep: ['./src/missing'] } }),
        },
      },
      files: {
        ...(suffixes && {
          'base.json': '{"compilerOptions":{"moduleSuffixes":[".native"]}}',
          'src/target.ts': 'export {}',
          'src/target/placeholder.txt': '',
          'fallback.native.ts': 'export const value = "ok"',
        }),
        [js ? 'src/main.js' : 'src/main.ts']: source,
        'outside/value.ts': 'export const value = 1',
        'packages/a/index.d.ts': 'export type Value = string; export declare const value: string',
        'packages/b/index.d.ts': 'export type Value = number; export declare const value: number',
      },
    })
    const dep = join(dir, 'node_modules/dep')
    if (scenario === 'missing root') {
      mkdirSync(dep)
      writeFileSync(join(dep, 'sub.d.ts'), 'export declare const x: number')
    } else if (linked) symlinkSync('../packages/a', dep, 'dir')
    else if (!absent) mkdirSync(dep)
    if (competitor) mkdirSync(join(dir, 'src/node_modules/dep'), { recursive: true })
    if (scenario === 'missing subpath') {
      mkdirSync(join(dep, 'deep'))
      writeFileSync(join(dep, 'index.d.ts'), 'export declare const value: string')
    }
    mkdirSync(join(dir, 'src/.worktree'))
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = join(dir, '.cache')
    mkdirSync(cacheDir)
    const outside = join(dir, 'outside/value.ts')
    let failures = 0
    if (scenario.startsWith('listed stat')) {
      const original = fs.statSync
      const mock = t.mock.method(fs, 'statSync', (path, ...args) => {
        if (path === outside) {
          failures++
          if (scenario === 'listed stat missing') return undefined
          throw Object.assign(new Error('stat failed'), { code: 'EIO' })
        }
        return original(path, ...args)
      })
      syncBuiltinESMExports()
      t.after(() => {
        mock.mock.restore()
        syncBuiltinESMExports()
      })
    }
    const memory = createProject({ tsconfig })
    const disk = () => createProject({ tsconfig, cacheDir })
    const initial = memory.check()
    assert.deepEqual(initial.map(d => d.code), before)
    assert.deepEqual(disk().check(), initial)
    if (scenario.startsWith('listed stat')) assert.ok(failures >= 2)
    assert.equal(readdirSync(cacheDir).some(name => name.endsWith('.snapshot')), false)
    for (const project of [memory, disk()]) {
      assert.deepEqual(project.check(), initial)
      assert.equal(project.stats.hits, 0)
    }
    if (competitor) {
      writeFileSync(join(dir, 'src/node_modules/dep/index.d.ts'), 'export declare const value: number')
    } else if (scenario === 'missing subpath') {
      writeFileSync(join(dep, 'deep/extra.d.ts'), 'export declare const added: number')
    } else if (suffixes) {
      writeFileSync(join(dir, 'src/target/index.native.ts'), 'export const value = 1')
    } else if (scenario === 'missing alias' || scenario === 'missing root') {
      mkdirSync(join(dir, 'node_modules/@types/dep'), { recursive: true })
      writeFileSync(join(dir, 'node_modules/@types/dep/index.d.ts'), 'export declare const value: string')
    } else if (linked) {
      rmSync(dep)
      symlinkSync('../packages/b', dep, 'dir')
    } else if (scenario.startsWith('ignored include')) {
      writeFileSync(join(dir, 'src/.worktree/error.ts'), 'const x: string = 1')
    } else if (scenario.startsWith('listed stat')) {
      writeFileSync(outside, 'export {}')
    } else {
      if (scenario === 'absent package') mkdirSync(dep)
      writeFileSync(join(dep, 'index.d.ts'), 'export declare const value: number')
    }
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), uppercase && !existsSync(join(dir, 'src/.WORKTREE')) ? [] : after)
    for (const project of [memory, disk()]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, 0)
    }
  })
}

test('TS7 requires a listed root entry reachable from each importer', t => {
  const { dir } = makeFakeTs7Project(t, {
    tsconfig: { files: ['a/main.ts', 'b/main.ts'] },
    files: {
      'a/main.ts': 'import "dep"',
      'b/main.ts': 'import "dep/sub"; import "dep"',
      'a/node_modules/dep/index.d.ts': 'export {}',
      'b/node_modules/dep/sub.d.ts': 'export {}',
      'b/node_modules/dep/index.d.ts': 'export {}',
    },
  })
  const listed = ['a/main.ts', 'b/main.ts', 'a/node_modules/dep/index.d.ts', 'b/node_modules/dep/sub.d.ts']
  const collect = () => collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, listed)
  assert.equal(collect().complete, false)
  listed.push('b/node_modules/dep/index.d.ts')
  assert.equal(collect().complete, true)
})

test('TS7 keeps package root cacheable under an aliased workspace parent directory', t => {
  const { dir } = makeFakeTs7Project(t, {
    tsconfig: { files: ['src/main.ts'] },
    files: {
      'src/main.ts': 'import "dep"',
      'node_modules/dep/index.d.ts': 'export {}',
    },
  })
  const aliasRoot = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-alias-')))
  t.after(() => cleanupTempDir(aliasRoot))
  const aliasDir = join(aliasRoot, 'proj')
  symlinkSync(dir, aliasDir, 'dir')
  const listed = ['src/main.ts', 'node_modules/dep/index.d.ts']
  assert.equal(collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], aliasDir, listed).complete, true)
})

for (const directive of ['@ts-ignore', '@ts-expect-error']) {
  test('TS7 declines snapshots for standalone ' + directive, t => {
    const { dir } = makeFakeTs7Project(t, {
      tsconfig: { files: ['main.ts'] },
      files: { 'main.ts': `// ${directive}\nconst x: string = 1` },
    })
    assert.equal(collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, ['main.ts']).complete, false)
  })
}

test('TS7 declines an exact uppercase .WORKTREE include', t => {
  const { dir } = makeFakeTs7Project(t, {
    tsconfig: { include: ['src/.WORKTREE/**/*.ts'] },
    files: { 'src/.WORKTREE/main.ts': 'export {}' },
  })
  assert.equal(collectTs7Probes([], { tsconfig: 'tsconfig.json' }, null, [], dir, ['src/.WORKTREE/main.ts']).complete, false)
})

for (const scenario of ['external types', 'internal symlink', 'nearer @types', 'external types with typesVersions', 'nested symlink', 'nearer @types with different case']) {
  test('TS7 package cache parity for ' + scenario, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const linked = scenario === 'internal symlink'
    const nested = scenario === 'nested symlink'
    const versioned = scenario === 'external types with typesVersions'
    const mixedCase = scenario === 'nearer @types with different case'
    const source = nested
      ? 'import { value } from "dep/lib/value"; const x: string = value'
      : 'import { value } from "dep"; const x: string = value'
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: { files: linked ? ['a/main.ts', 'b/main.ts'] : ['src/main.ts'], compilerOptions: { types: [] } },
      files: {
        ...(versioned ? {
          'src/node_modules/dep/package.json': '{"types":"../../../shared/new.d.ts","typesVersions":{"<6":{"*":["legacy/*"]}}}',
        } : {}),
        ...(nested ? {
          'node_modules/dep/lib/value/index.d.ts': 'export declare const value: string',
          'node_modules/dep/lib/other.d.ts': 'export declare const value: number',
        } : {}),
        'shared/a.d.ts': 'export declare const value: string',
        'shared/b.d.ts': 'export declare const value: number',
        ...(linked ? { 'a/main.ts': source, 'b/main.ts': source } : { 'src/main.ts': source }),
        ...(scenario === 'external types'
          ? { 'node_modules/dep/package.json': '{"types":"../../shared/a.d.ts"}' }
          : { 'node_modules/dep/index.d.ts': 'export declare const value: string' }),
      },
    })
    const link = join(dir, nested ? 'node_modules/dep/lib/value.d.ts' : 'a/node_modules/dep/index.d.ts')
    const types = join(dir, 'src/node_modules/@types', mixedCase ? 'Dep' : 'dep')
    if (nested) {
      symlinkSync('value/index.d.ts', link)
    } else if (linked) {
      mkdirSync(join(dir, 'a/node_modules/dep'), { recursive: true })
      symlinkSync(join(dir, 'shared/a.d.ts'), link)
    } else if (scenario === 'nearer @types' || mixedCase) mkdirSync(types, { recursive: true })
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = join(dir, '.cache')
    mkdirSync(cacheDir)
    const memory = createProject({ tsconfig })
    const disk = () => createProject({ tsconfig, cacheDir })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(disk().check(), [])
    assert.equal(readdirSync(cacheDir).some(name => name.endsWith('.snapshot')), false)
    if (versioned) {
      writeFileSync(join(dir, 'shared/new.d.ts'), 'export declare const value: number')
    } else if (nested) {
      rmSync(link)
      symlinkSync('other.d.ts', link)
    } else if (linked) {
      rmSync(link)
      symlinkSync(join(dir, 'shared/b.d.ts'), link)
    } else if (scenario === 'external types') {
      writeFileSync(join(dir, 'node_modules/dep/package.json'), '{"types":"../../shared/b.d.ts"}')
    } else {
      writeFileSync(join(types, 'index.d.ts'), 'export declare const value: number')
    }
    const fresh = createProject({ tsconfig }).check()
    const resolves = !mixedCase || existsSync(join(dir, 'src/node_modules/@types/dep/index.d.ts'))
    assert.deepEqual(fresh.map(d => d.code), resolves ? [2322] : [])
    for (const project of [memory, disk()]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, 0)
    }
  })
}

for (const [specifier, manifest, path = 'src/node_modules/dep/package.json'] of [
  ['dep/sub', { typesVersions: { '*': { sub: ['../../../shared/new.d.ts'] } } }],
  ['dep', { exports: './unused.js', types: '../../../shared/new.d.ts' }],
  ['dep/sub', { types: '../../../shared/new.d.ts' }, 'node_modules/dep/sub/package.json'],
  ['dep/sub', { typesVersions: { '*': { sub: ['../../../shared/new.d.ts'] } } }, 'src/node_modules/dep/Package.json'],
] as const) {
  test('TS7 skips cache for external mapping for ' + specifier + ' via ' + path, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const listed = path === 'node_modules/dep/sub/package.json' ? 'node_modules/dep/sub/index.d.ts' : specifier === 'dep' ? 'node_modules/dep/index.d.ts' : 'node_modules/dep/sub.d.ts'
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: { files: ['src/main.ts'], compilerOptions: { types: [], resolvePackageJsonExports: false } },
      files: {
        'src/main.ts': `import { value } from "${specifier}"; const x: string = value`,
        [path]: JSON.stringify(manifest),
        [listed]: 'export declare const value: string',
        'shared/other.d.ts': '',
      },
    })
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = join(dir, '.cache')
    mkdirSync(cacheDir)
    const memory = createProject({ tsconfig })
    const disk = () => createProject({ tsconfig, cacheDir })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(disk().check(), [])
    assert.equal(collectTs7Probes([], { tsconfig }, null, [], dir, ['src/main.ts', listed]).complete, false)
    assert.equal(readdirSync(cacheDir).some(name => name.endsWith('.snapshot')), false)
    writeFileSync(join(dir, 'shared/new.d.ts'), 'export declare const value: number')
    const fresh = createProject({ tsconfig }).check()
    const resolves = existsSync(join(dir, path.toLowerCase()))
    assert.deepEqual(fresh.map(d => d.code), resolves ? [2322] : [])
    for (const project of [memory, disk()]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, 0)
    }
  })
}

for (const specifier of ['dep', 'dep/sub']) {
  for (const manifest of ['{"typings":"../outside.d.ts"}', '{"main":"../outside.js"}', '{', '{"typesVersions":{}}']) {
    test(`TS7 rejects unsafe ${specifier}/package.json containing ${manifest}`, t => {
      const listed = `node_modules/${specifier}/index.d.ts`
      const { dir } = enterFakeTs7Project(t, {
        tsconfig: { files: ['src/main.ts'], compilerOptions: { types: [] } },
        files: {
          'src/main.ts': `import "${specifier}"`,
          [listed]: '',
          [`node_modules/${specifier}/package.json`]: manifest,
        },
      })
      const tsconfig = join(dir, 'tsconfig.json')
      assert.equal(collectTs7Probes([], { tsconfig }, null, [], dir, ['src/main.ts', listed]).complete, false)
    })
  }
}

for (const [scenario, title] of [
  ['import', 'skips cache for newly added nested subpath types'],
  ['types', 'skips cache for nested subpath targets in compilerOptions.types'],
  ['reference', 'skips cache for nested subpath targets in reference types'],
  ['direct', 'skips cache for custom typeRoots'],
  ['inherited', 'skips cache for inherited custom typeRoots'],
  ['file', 'caches unchanged file-only subpaths'],
  ['deep', 'caches deep file-only subpaths with an empty nearer package'],
] as const) {
  test(`TS7 ${title}`, t => {
    const nested = scenario !== 'file' && scenario !== 'deep'
    const custom = scenario === 'direct' || scenario === 'inherited'
    const root = custom ? 'types' : 'node_modules'
    const global = custom || scenario === 'types' || scenario === 'reference'
    const specifier = scenario === 'deep' ? 'dep/a/b' : 'dep/sub'
    const declaration = global ? 'declare const value' : 'export declare const value'
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const listed = nested ? `${root}/dep/sub/index.d.ts` : `node_modules/${specifier}.d.ts`
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: {
        ...(scenario === 'inherited' ? { extends: './base.json' } : {}),
        files: ['src/main.ts'],
        compilerOptions: {
          ...(scenario === 'direct' ? { typeRoots: ['./types'] } : {}),
          types: custom || scenario === 'types' ? [specifier] : [],
          resolvePackageJsonExports: false,
        },
      },
      files: {
        ...(scenario === 'inherited' ? { 'base.json': '{"compilerOptions":{"typeRoots":["./types"]}}' } : {}),
        'src/main.ts': [
          scenario === 'reference' ? `/// <reference types="${specifier}" />` :
            global ? '' : `import { value } from "${specifier}"`,
          'const x: string = value',
        ].join('\n'),
        [listed]: `${declaration}: string`,
        ...(nested ? {
          [`${root}/dep/sub/package.json`]: '{"types":"./nested/new.d.ts"}',
          [`${root}/dep/sub/nested/other.d.ts`]: '',
        } : {}),
      },
    })
    if (scenario === 'deep') mkdirSync(join(dir, 'src/node_modules/dep'), { recursive: true })
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = join(dir, '.cache')
    mkdirSync(cacheDir)
    const memory = createProject({ tsconfig })
    const disk = () => createProject({ tsconfig, cacheDir })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(disk().check(), [])
    if (nested) {
      assert.equal(collectTs7Probes([], { tsconfig }, null, [], dir, ['src/main.ts', listed]).complete, false)
      writeFileSync(join(dir, `${root}/dep/sub/nested/new.d.ts`), `${declaration}: number`)
    }
    if (scenario === 'deep') {
      for (const project of [memory, disk()]) {
        assert.deepEqual(project.check(), [])
        assert.equal(project.stats.hits, 1)
      }
      mkdirSync(join(dir, 'src/node_modules/dep/a'))
      writeFileSync(join(dir, 'src/node_modules/dep/a/b.d.ts'), `${declaration}: number`)
    }
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), scenario === 'file' ? [] : [2322])
    for (const project of [memory, disk()]) {
      const hits = project.stats.hits
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits - hits, scenario === 'file' ? 1 : 0)
    }
  })
}

test('TS7 skips cache for scoped reference types subpaths without a manifest', t => {
  const listed = 'node_modules/@scope/dep/sub/index.d.ts'
  const { dir } = enterFakeTs7Project(t, {
    tsconfig: { files: ['src/main.ts'], compilerOptions: { types: [] } },
    files: {
      'src/main.ts': '/// <reference types="@scope/dep/sub" />',
      [listed]: '',
    },
  })
  const tsconfig = join(dir, 'tsconfig.json')
  assert.equal(collectTs7Probes([], { tsconfig }, null, [], dir, ['src/main.ts', listed]).complete, false)
})

for (const [source, reference, typesPath] of [
  ['direct compilerOptions.types', '', 'dep/sub'],
  ['inherited compilerOptions.types', '', 'dep/sub'],
  ['reference types="dep"', 'dep', 'dep'],
  ['reference types="@scope/dep"', '@scope/dep', 'scope__dep'],
] as const) {
  test(`TS7 skips cache for ${source} when an @types directory gains an index`, t => {
    const previous = process.env.PULSEC_TS_PATH
    process.env.PULSEC_TS_PATH = resolve(import.meta.dirname, '../../../node_modules/typescript-7')
    t.after(() => {
      if (previous === undefined) delete process.env.PULSEC_TS_PATH
      else process.env.PULSEC_TS_PATH = previous
    })
    const compilerOptions = { types: reference ? [] : ['dep/sub'] }
    const listed = `node_modules/${reference || 'dep/sub'}.d.ts`
    const typesDir = `node_modules/@types/${typesPath}`
    const { dir } = enterFakeTs7Project(t, {
      tsconfig: {
        files: ['src/main.ts'],
        ...(source !== 'inherited compilerOptions.types' ? { compilerOptions } : { extends: './base.json' }),
      },
      files: {
        'base.json': JSON.stringify({ compilerOptions }),
        'src/main.ts': (reference ? `/// <reference types="${reference}" />\n` : '') + 'const x: string = value',
        [listed]: 'declare const value: string',
        [typesDir + '/other.d.ts']: '',
      },
    })
    const tsconfig = join(dir, 'tsconfig.json')
    const cacheDir = join(dir, '.cache')
    mkdirSync(cacheDir)
    const memory = createProject({ tsconfig })
    const disk = () => createProject({ tsconfig, cacheDir })
    assert.deepEqual(memory.check(), [])
    assert.deepEqual(disk().check(), [])
    const probes = collectTs7Probes([], { tsconfig }, null, [], dir, ['src/main.ts', listed])
    writeFileSync(join(dir, typesDir, 'index.d.ts'), 'declare const value: number')
    const fresh = createProject({ tsconfig }).check()
    assert.deepEqual(fresh.map(d => d.code), [2322])
    for (const project of [memory, disk()]) {
      assert.deepEqual(project.check(), fresh)
      assert.equal(project.stats.hits, 0)
    }
    assert.equal(probes.complete, false)
  })
}
