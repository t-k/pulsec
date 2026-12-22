import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const here = import.meta.dirname
const vendorDir = resolve(here, 'vendor')
const vendorNative = resolve(vendorDir, 'native')
if (process.argv.includes('--clean-vendor')) {
  rmSync(vendorDir, { recursive: true, force: true })
  process.exit(0)
}
if (process.argv.includes('--stage-vendor')) {
  const repoNative = resolve(here, '../../../native')
  rmSync(vendorDir, { recursive: true, force: true })
  for (const sub of ['check', 'check/generated', 'compiler', 'compiler/generated', 'runtime']) {
    const srcDir = resolve(repoNative, sub)
    const dstDir = resolve(vendorNative, sub)
    mkdirSync(dstDir, { recursive: true })
    for (const name of readdirSync(srcDir).filter(f => /\.[ch]$/.test(f)).sort()) {
      cpSync(resolve(srcDir, name), resolve(dstDir, name))
    }
  }
  process.exit(0)
}
const unit = process.argv.includes('--unit')
const lintOnly = process.argv.includes('--lint-only')
if (unit && lintOnly) throw new Error('--unit requires v2')
const output = resolve(process.env.PULSEC_C_OUT || resolve(here, unit ? 'build/core-test' : lintOnly ? 'build/lint-only' : '../build/pulsec-check-c'))
const repoNative = resolve(here, '../../../native')
const native = existsSync(repoNative) ? '../../../native' : 'vendor/native'
const core = ['type-ir', 'type-ops', 'stmt-check', 'type-flow', 'generated/Custard',
  'generated/PulsecTypeIR', 'generated/PulsecTypeOps', 'generated/PulsecStmtCheck']
const hash = createHash('sha256')
for (const dir of [here, ...['check', 'check/generated', 'compiler', 'compiler/generated', 'runtime'].map(d => resolve(here, native, d))]) {
  for (const name of readdirSync(dir).filter(f => /\.[ch]$/.test(f)).sort()) {
    hash.update(dir.slice(resolve(here, native).length)).update('/').update(name).update('\0').update(readFileSync(resolve(dir, name)))
  }
}
const v2 = resolve(here, 'v2')
for (const name of readdirSync(v2, { recursive: true }).filter(f => /\.[ch]$/.test(f)).sort()) {
  hash.update('v2/').update(name).update('\0').update(readFileSync(resolve(v2, name)))
}
const flags = ['-std=c11', '-D_XOPEN_SOURCE=700', ...(process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : []),
  '-pthread', '-I' + native,
  ...['check', 'check/generated', 'compiler', 'runtime'].map(dir => '-I' + native + '/' + dir)]
const macosMinFlags = process.platform === 'darwin' && process.env.MACOSX_DEPLOYMENT_TARGET
  ? [`-mmacosx-version-min=${process.env.MACOSX_DEPLOYMENT_TARGET}`]
  : []
const extraCflags = (process.env.PULSEC_CHECK_CFLAGS || '').trim().split(/\s+/).filter(Boolean)
const sanitize = process.argv.includes('--sanitize')
mkdirSync(dirname(output), { recursive: true })
const sources = [unit ? 'test/core.c' : 'main.c', 'project.c', 'syntax.c', 'legacy_engine.c']
if (lintOnly) flags.push('-DPULSEC_LINT_ONLY')
mkdirSync(resolve(here, 'build'), { recursive: true })
// Module discovery and tokenization require the shared analyzer and extracted parser.
sources.push(native + '/compiler/analyzer.c', native + '/compiler/generated/Custard.c')
function defaultCompiler() {
  if (process.platform === 'darwin') return '/usr/bin/clang'
  for (const candidate of ['clang', 'cc', 'gcc']) {
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore' })
    if (!probe.error && probe.status === 0) return candidate
  }
  return 'cc'
}
const cc = process.env.CC || defaultCompiler()
if (!lintOnly) {
  const req = createRequire(import.meta.url)
  const listLibDts = (dir) => (existsSync(dir) ? readdirSync(dir).filter(f => /^lib\..+\.d\.ts$/.test(f)).sort() : [])
  const readTsVersion = (dir) => {
    for (const candidate of [resolve(dir, '../package.json'), resolve(dir, 'package.json')]) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8'))
        if (typeof pkg?.version === 'string' && pkg.version) return pkg.version
      } catch {
        // try next
      }
    }
    return 'unknown'
  }
  const libDirFromTsPath = (tsPath) => {
    const abs = resolve(tsPath)
    if (existsSync(resolve(abs, 'lib'))) return resolve(abs, 'lib')
    if (existsSync(abs) && listLibDts(abs).length > 0) return abs
    if (existsSync(dirname(abs)) && listLibDts(dirname(abs)).length > 0) return dirname(abs)
    try {
      const resolved = req.resolve(tsPath, { paths: [process.cwd(), here] })
      const parent = dirname(resolved)
      if (existsSync(resolve(parent, 'lib'))) return resolve(parent, 'lib')
      return parent
    } catch {
      return abs
    }
  }

  let lib = null
  if (process.env.PULSEC_TS_LIB) {
    lib = resolve(process.env.PULSEC_TS_LIB)
  } else if (process.env.PULSEC_TS_PATH) {
    lib = libDirFromTsPath(process.env.PULSEC_TS_PATH)
  } else {
    lib = resolve(here, '../../../node_modules/typescript/lib')
    if (!existsSync(lib)) {
      try {
        lib = resolve(dirname(req.resolve('typescript/package.json', { paths: [process.cwd(), here] })), 'lib')
      } catch {
        // fall through to git-common-dir check
      }
    }
    if (!existsSync(lib)) {
      // A linked worktree may share the dependency installation of its main checkout.
      const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: here, encoding: 'utf8' })
      if (git.status === 0) lib = resolve(dirname(git.stdout.trim()), 'node_modules/typescript/lib')
    }
    if (!existsSync(lib) || listLibDts(lib).length === 0) {
      try {
        const aliasLib = resolve(dirname(req.resolve('typescript-6/package.json', { paths: [process.cwd(), here] })), 'lib')
        if (listLibDts(aliasLib).length > 0) lib = aliasLib
      } catch {
        // keep original lib for error reporting
      }
    }
  }
  if (!existsSync(lib)) {
    throw new Error('Install TypeScript 5.9.3-6.x or set PULSEC_TS_LIB / PULSEC_TS_PATH to its lib directory')
  }
  const version = readTsVersion(lib)
  const inputs = listLibDts(lib)
  if (inputs.length === 0) {
    throw new Error(
      `No lib.*.d.ts files found in ${lib} (detected TypeScript ${version}). TypeScript 5.9.3-6.x is required; set PULSEC_TS_LIB, PULSEC_TS_PATH, or add "typescript-6": "npm:typescript@6.0.3".`
    )
  }
  const dir = mkdtempSync(resolve(here, 'build/snapshot-'))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  const generator = resolve(dir, 'gen_lib_snapshot')
  const image = resolve(dir, 'libs.bin')
  const assembly = resolve(dir, 'libs.s')
  const shared = ['v2/lexer.c', 'v2/parser.c', 'v2/binder.c', 'v2/snapshot.c',
    native + '/check/v2-snapshot.c', native + '/check/generated/PulsecV2Snapshot.c']
  sources.push('v2/v2.c', 'v2/diag.c', 'v2/types.c', 'v2/relate.c', 'v2/check.c', ...shared, assembly)
  function run(command, args) {
    const result = spawnSync(command, args, { cwd: here, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
  run(process.env.HOST_CC || cc, [...flags, '-O2', '-DV2_GENERATOR', ...shared, 'v2/gen_lib_snapshot.c', '-o', generator])
  run(generator, [image, version, ...inputs.flatMap(f => [resolve(lib, f), f.slice(4, -5)])])
  hash.update('libs.bin\0').update(readFileSync(image))
  const mac = process.platform === 'darwin'
  const label = mac ? '_v2_image' : 'v2_image'
  writeFileSync(assembly, [
    mac ? '.section __TEXT,__const' : '.section .rodata',
    '.balign 8', '.globl ' + label, label + ':', '.incbin ' + JSON.stringify(image),
    '.globl ' + label + '_end', label + '_end:', mac ? '' : '.section .note.GNU-stack,"",@progbits', ''
  ].join('\n'))
}
const cacheVersion = 'pulsec-c-cache-' + hash.digest('hex').slice(0, 16)
flags.push(`-DPULSEC_CACHE_VERSION="${cacheVersion}"`)
const debug = process.argv.includes('--debug')
const lto = process.platform === 'darwin' ? '-flto=thin' : '-flto'
const release = ['-O3']
if (!sanitize && !debug && spawnSync(cc, [...extraCflags, lto, '-x', 'c', '-', '-o', '/dev/null'], {
  input: 'int main(void) { return 0; }', stdio: ['pipe', 'ignore', 'ignore']
}).status === 0) release.push(lto)
const result = spawnSync(cc, [
  ...flags, ...macosMinFlags, ...extraCflags,
  ...(sanitize ? ['-DPULSEC_SANITIZE', '-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer'] : debug ? ['-g', '-O0'] : release),
  ...sources,
  ...core.map(file => native + '/check/' + file + '.c'), '-o', output
], { cwd: here, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
