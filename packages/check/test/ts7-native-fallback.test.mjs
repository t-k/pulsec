import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkFiles, createProject } from '../src/index.mjs'
import { detectTs7Native, parseTscDiagnostics } from '../src/ts7-native.mjs'

const checkCli = resolve(import.meta.dirname, '../bin/pulsec-check.mjs')
const nativeCheckBin = resolve(import.meta.dirname, '../build/pulsec-check-c')

function makeFakeTs7Project(t, { version = '7.1.2', tsconfig, files = {}, tscScript } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-native-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const tsDir = join(dir, 'node_modules', 'typescript')
  const binDir = join(tsDir, 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(
    join(tsDir, 'package.json'),
    JSON.stringify({ name: 'typescript', version, bin: { tsc: 'bin/tsc' } }),
  )

  const countDir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-ts7-count-')))
  t.after(() => rmSync(countDir, { recursive: true, force: true }))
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

  // Default tsconfig uses noUncheckedIndexedAccess: true so pulsec-check-c declines with exit 2
  const cfg = tsconfig ?? {
    compilerOptions: {
      strict: true,
      noUncheckedIndexedAccess: true,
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
  t.after(() => rmSync(dir, { recursive: true, force: true }))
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
