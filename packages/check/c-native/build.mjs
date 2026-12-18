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
const sanitize = process.argv.includes('--sanitize')
mkdirSync(dirname(output), { recursive: true })
const sources = [unit ? 'test/core.c' : 'main.c', 'project.c', 'syntax.c', 'legacy_engine.c']
if (lintOnly) flags.push('-DPULSEC_LINT_ONLY')
mkdirSync(resolve(here, 'build'), { recursive: true })
// Module discovery and tokenization require the shared analyzer and extracted parser.
sources.push(native + '/compiler/analyzer.c', native + '/compiler/generated/Custard.c')
const cc = process.env.CC || (process.platform === 'darwin' ? '/usr/bin/clang' : 'clang')
if (!lintOnly) {
  let lib = resolve(process.env.PULSEC_TS_LIB || resolve(here, '../../../node_modules/typescript/lib'))
  if (!process.env.PULSEC_TS_LIB && !existsSync(lib)) {
    try {
      const req = createRequire(import.meta.url)
      lib = resolve(dirname(req.resolve('typescript/package.json')), 'lib')
    } catch {
      // fall through to git-common-dir check
    }
  }
  if (!process.env.PULSEC_TS_LIB && !existsSync(lib)) {
    // A linked worktree may share the dependency installation of its main checkout.
    const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: here, encoding: 'utf8' })
    if (git.status === 0) lib = resolve(dirname(git.stdout.trim()), 'node_modules/typescript/lib')
  }
  if (!existsSync(lib)) throw new Error('Install TypeScript or set PULSEC_TS_LIB to its lib directory')
  const version = JSON.parse(readFileSync(resolve(lib, '../package.json'))).version
  const inputs = readdirSync(lib).filter(f => /^lib\..+\.d\.ts$/.test(f)).sort()
  if (inputs.length === 0) throw new Error(`No lib.*.d.ts files found in ${lib}`)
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
const result = spawnSync(cc, [
  ...flags, ...(sanitize ? ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer'] : ['-O2']),
  ...sources,
  ...core.map(file => native + '/check/' + file + '.c'), '-o', output
], { cwd: here, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
