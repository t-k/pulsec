import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import { FIXTURES, benchEnv, prepareLintStage, rotated, validateLintRun } from '../bench/bench-ci.mts'

type Tool = 'pulsec' | 'biome' | 'oxlint' | 'eslint'
const expected = { files: ['0.ts', '1.ts'], dir: '/stage', declarations: 0 }
const out = (status: number, stdout: unknown, stderr: unknown = '') => ({
  status,
  stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
  stderr: typeof stderr === 'string' ? stderr : JSON.stringify(stderr) + '\n',
})

const pulsec = (status: number, rules: string[], stats: object = {}) =>
  out(status, rules.map((ruleId) => ({ fileName: 'a.ts', line: 1, column: 1, ruleId, message: 'm' })),
    { TypedLint: 2, Unsupported: 0, Diagnostics: rules.length, ...stats })
const biome = (status: number, diagnostics: object[], summary: object = {}) =>
  out(status, { summary: { changed: 0, unchanged: 2, skipped: 0, diagnosticsNotPrinted: 0, ...summary }, diagnostics })
const oxlint = (status: number, diagnostics: object[], files = 2, rules = 2) =>
  out(status, { diagnostics, number_of_files: files, number_of_rules: rules })
const eslint = (status: number, messages: object[], files = 2) =>
  out(status, Array.from({ length: files }, (_, i) => ({ filePath: `/stage/${i}.ts`, messages: i ? [] : messages })))
const error = (key: string, value: string) => ({ severity: 'error', message: 'm', [key]: value })

const clean: Record<Tool, ReturnType<typeof out>> = {
  pulsec: pulsec(0, []), biome: biome(0, []), oxlint: oxlint(0, []), eslint: eslint(0, []),
}
const found: Record<Tool, ReturnType<typeof out>> = {
  pulsec: pulsec(1, ['no-debugger', 'no-floating-promises']),
  biome: biome(1, [error('category', 'lint/suspicious/noDebugger'), error('category', 'lint/nursery/noFloatingPromises')]),
  oxlint: oxlint(1, [error('code', 'eslint(no-debugger)'), error('code', 'typescript(no-floating-promises)')]),
  eslint: eslint(1, [
    { ruleId: 'no-debugger', severity: 2, message: 'm' },
    { ruleId: '@typescript-eslint/no-floating-promises', severity: 2, message: 'm' },
  ]),
}
const tools = Object.keys(clean) as Tool[]

test('accepts clean runs and counts only the two compared rules', () => {
  for (const tool of tools) {
    assert.deepEqual(validateLintRun(tool, clean[tool], expected), {
      files: 2, findings: 0, rules: { 'no-debugger': 0, 'no-floating-promises': 0 },
    }, tool)
    assert.deepEqual(validateLintRun(tool, found[tool], expected), {
      files: 2, findings: 2, rules: { 'no-debugger': 1, 'no-floating-promises': 1 },
    }, tool)
  }
})

test('rejects crashes, non-JSON output and exit codes that contradict the findings', () => {
  for (const tool of tools) {
    assert.throws(() => validateLintRun(tool, { ...clean[tool], status: 2 }, expected), /rc=2/, tool)
    assert.throws(() => validateLintRun(tool, { ...clean[tool], status: -1 }, expected), /rc=-1/, tool)
    assert.throws(() => validateLintRun(tool, { ...clean[tool], status: 1 }, expected), /contradicts 0 findings/, tool)
    assert.throws(() => validateLintRun(tool, { ...found[tool], status: 0 }, expected), /contradicts 2 findings/, tool)
    assert.throws(() => validateLintRun(tool, { ...clean[tool], stdout: 'Failed to find type-aware linter executable.' }, expected), /unparsable/, tool)
    assert.throws(() => validateLintRun(tool, { ...clean[tool], stdout: '{}' }, expected), /unparsable/, tool)
  }
})

test('rejects zero and mismatched file counts', () => {
  const runs: [Tool, ReturnType<typeof out>][] = [
    ['pulsec', pulsec(0, [], { TypedLint: 0 })], ['pulsec', pulsec(0, [], { TypedLint: 1 })],
    ['biome', biome(0, [], { unchanged: 0 })], ['biome', biome(0, [], { unchanged: 3 })],
    ['oxlint', oxlint(0, [], 0)], ['oxlint', oxlint(0, [], 1)],
    ['eslint', eslint(0, [], 0)], ['eslint', eslint(0, [], 1)],
  ]
  for (const [tool, run] of runs) assert.throws(() => validateLintRun(tool, run, expected), /linted \d files, expected 2/, tool)
  // An empty expectation must never turn an empty run into a success.
  assert.throws(() => validateLintRun('oxlint', oxlint(0, [], 0), { ...expected, files: [] }), /linted 0 files/)
  // pulsec also counts declaration roots, the other tools never receive them.
  assert.equal(validateLintRun('pulsec', pulsec(0, [], { TypedLint: 3 }), { ...expected, declarations: 1 }).files, 2)
  assert.throws(() => validateLintRun('pulsec', pulsec(0, []), { ...expected, declarations: 1 }), /linted 1 files, expected 2/)
})

test('rejects tsconfig errors, parser errors and rules outside the comparison', () => {
  const floating = error('code', 'typescript(no-floating-promises)')
  const runs: [Tool, ReturnType<typeof out>, RegExp][] = [
    ['oxlint', oxlint(1, [error('code', 'typescript(tsconfig-error)')]), /unexpected diagnostic typescript\(tsconfig-error\)/],
    ['oxlint', oxlint(1, [floating, { ...error('code', 'typescript(tsconfig-error)'), severity: 'warning' }]), /unexpected diagnostic typescript\(tsconfig-error\)/],
    ['oxlint', oxlint(1, [{ severity: 'error', message: 'Unexpected token' }]), /unexpected diagnostic \(no rule\): Unexpected token/],
    ['oxlint', oxlint(1, [error('code', 'eslint(no-unused-vars)')]), /unexpected diagnostic eslint\(no-unused-vars\)/],
    ['oxlint', oxlint(0, [], 2, 1), /1 rules/],
    ['biome', biome(1, [error('category', 'parse')]), /unexpected diagnostic parse/],
    ['biome', biome(1, [error('category', 'lint/nursery/noFloatingPromises'), error('category', 'internalError/fs')]), /unexpected diagnostic internalError/],
    ['biome', biome(1, [{ ...error('category', 'internalError/panic'), severity: 'fatal' }]), /unexpected diagnostic internalError/],
    ['biome', biome(1, [error('category', 'lint/suspicious/noExplicitAny')]), /unexpected diagnostic lint.suspicious.noExplicitAny/],
    ['biome', biome(0, [], { skipped: 1 }), /skipped/],
    ['biome', biome(0, [], { diagnosticsNotPrinted: 1 }), /not printed/],
    ['pulsec', pulsec(1, ['await-thenable']), /unexpected diagnostic await-thenable/],
    ['pulsec', out(1, [{ code: 5083, message: 'Cannot read file' }], { TypedLint: 2, Unsupported: 0, Diagnostics: 1 }), /unexpected diagnostic TS5083/],
    ['pulsec', pulsec(0, [], { Unsupported: 1 }), /unsupported/],
    ['pulsec', out(0, []), /statistics/],
    ['eslint', eslint(1, [{ ruleId: null, fatal: true, severity: 2, message: 'Parsing error' }]), /unexpected diagnostic \(no rule\): \/stage\/0\.ts: Parsing error/],
    ['eslint', eslint(1, [{ ruleId: 'no-undef', severity: 2, message: 'm' }]), /unexpected diagnostic no-undef/],
    ['eslint', eslint(0, [{ ruleId: null, severity: 1, message: 'File ignored because of a matching ignore pattern.' }]), /unexpected diagnostic \(no rule\): \/stage\/0\.ts: File ignored/],
  ]
  for (const [tool, run, message] of runs) assert.throws(() => validateLintRun(tool, run, expected), message, `${tool} ${message}`)
  // The only warnings that pass are about suppression comments, and they do not count as findings.
  const warning = (key: string, value: string) => ({ ...error(key, value), severity: 'warning' })
  const unused = { ruleId: null, severity: 1, message: "Unused eslint-disable directive (no problems were reported from 'no-undef')." }
  assert.equal(validateLintRun('biome', biome(0, [warning('category', 'suppressions/unused')]), expected).findings, 0)
  for (const message of [unused.message, 'Unused eslint-enable directive (no matching eslint-disable directives were found).']) {
    assert.equal(validateLintRun('eslint', eslint(0, [{ ...unused, message }]), expected).findings, 0)
  }
  const warnings: [Tool, ReturnType<typeof out>, RegExp][] = [
    ['biome', biome(0, [warning('category', 'lint/suspicious/noExplicitAny')]), /unexpected diagnostic lint.suspicious.noExplicitAny/],
    ['oxlint', oxlint(0, [warning('code', 'eslint(no-unused-vars)')]), /unexpected diagnostic eslint\(no-unused-vars\)/],
    ['eslint', eslint(0, [{ ruleId: 'no-undef', severity: 1, message: 'm' }]), /unexpected diagnostic no-undef/],
    ['eslint', eslint(0, [{ ...unused, message: 'Something else' }]), /unexpected diagnostic \(no rule\)/],
    ['eslint', eslint(0, [{ ...unused, ruleId: 'no-undef' }]), /unexpected diagnostic no-undef/],
  ]
  for (const [tool, run, message] of warnings) assert.throws(() => validateLintRun(tool, run, expected), message, `${tool} ${message}`)
})

test('holds ESLint to the exact file set, not to its size', () => {
  const run = (...files: string[]) => out(0, files.map((filePath) => ({ filePath, messages: [] })))
  const check = (files: string[], ...reported: string[]) => validateLintRun('eslint', run(...reported), { ...expected, files }).files
  const sep = process.platform === 'win32' ? '\\' : '/'
  assert.equal(check(['src/a.ts', `src${sep}b.ts`], '/stage/src/b.ts', '/stage/src/a.ts'), 2)
  assert.throws(() => check(['a.ts', 'b.ts'], '/stage/a.ts', '/stage/a.ts'), /a\.ts reported twice/)
  assert.throws(() => check(['a.ts', 'b.ts'], '/stage/a.ts', '/stage/c.ts'), /missing: b\.ts; unexpected: c\.ts/)
  assert.throws(() => check(['a.ts', 'b.ts'], '/stage/a.ts', '/other/b.ts'), /missing: b\.ts; unexpected: \.\.\/other\/b\.ts/)
  assert.throws(() => check(['a.ts', 'b.ts'], '/stage/a.ts'), /linted 1 files, expected 2/)
})

test('rejects a pulsec run that printed fewer diagnostics than it counted', () => {
  assert.throws(() => validateLintRun('pulsec', pulsec(0, [], { Diagnostics: 1 }), expected), /printed 0 of 1 diagnostics/)
  assert.throws(() => validateLintRun('pulsec', pulsec(1, ['no-debugger'], { Diagnostics: 0 }), expected), /printed 1 of 0 diagnostics/)
  assert.throws(() => validateLintRun('pulsec', pulsec(0, [], { Diagnostics: undefined }), expected), /printed 0 of undefined/)
})

test('does not pass an inherited engine choice on to the measured tools', () => {
  assert.deepEqual(benchEnv({ PULSEC_C_V2: '0', Pulsec_C_V2: '1', PULSEC_C_V2_TRACE_DECLINE: '1', HOME: '/h' }), { PULSEC_C_V2_TRACE_DECLINE: '1', HOME: '/h' })
  assert.equal('PULSEC_C_V2' in benchEnv(), false)
})

test('rotates the tool order so that every tool takes every position', () => {
  assert.deepEqual([0, 1, 2, 3].map((round) => rotated(['a', 'b', 'c'], round).join('')), ['abc', 'bca', 'cab', 'abc'])
  assert.deepEqual(rotated([], 1), [])
})

function stage(t: import('node:test').TestContext, files: Record<string, string | object>, tsconfig = 'tsconfig.lint.json', dropBiomeSuppressions = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-bench-stage-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, 'src-repo', name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const target = join(root, 'stage')
  return { target, run: () => prepareLintStage(ts, { name: 'case', dir: join(root, 'src-repo'), tsconfig, target, dropBiomeSuppressions }) }
}
const options = { strict: true, noEmit: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: [] }

test('stages one normalized tsconfig and the exact root set, leaving nearer configs and tests behind', (t) => {
  const { target, run } = stage(t, {
    'pkg/package.json': { name: 'pkg' },
    'pkg/tsconfig.json': { compilerOptions: { ...options, types: ['vitest'] }, include: ['src'] },
    'pkg/tsconfig.lint.json': {
      extends: './tsconfig.json', compilerOptions: { types: [] },
      include: ['src/**/*', 'env.d.ts'], exclude: ['**/*.test.ts', '**/dep.ts'],
    },
    'pkg/env.d.ts': 'declare const env: string\n',
    'pkg/src/tsconfig.json': { compilerOptions: { moduleResolution: 'node' } },
    'pkg/src/a.ts': "import { dep } from './dep'\nexport const a = dep + env\n",
    'pkg/src/b.tsx': 'export const b = 1\n',
    'pkg/src/c.mts': 'export const c = 1\n',
    'pkg/src/d.cts': 'export const d = 1\n',
    'pkg/src/e.d.mts': 'export declare const e: number\n',
    'pkg/src/dep.ts': 'export const dep = "x"\n',
    'pkg/src/a.test.ts': 'debugger\n',
  }, 'pkg/tsconfig.lint.json')
  const result = run()
  assert.deepEqual(result.files, ['pkg/src/a.ts', 'pkg/src/b.tsx', 'pkg/src/c.mts', 'pkg/src/d.cts'])
  assert.equal(result.declarations, 2)
  assert.equal(result.tsconfig, 'pkg/tsconfig.json')
  const config = JSON.parse(readFileSync(join(target, 'pkg/tsconfig.json'), 'utf8'))
  assert.deepEqual(config.compilerOptions, options)
  assert.deepEqual(config.files.toSorted(), ['./env.d.ts', './src/a.ts', './src/b.tsx', './src/c.mts', './src/d.cts', './src/e.d.mts'])
  assert.ok(existsSync(join(target, 'pkg/src/dep.ts')), 'imported non-root files stay resolvable')
  assert.ok(existsSync(join(target, 'pkg/package.json')))
  for (const left of ['pkg/src/tsconfig.json', 'pkg/src/a.test.ts', 'pkg/tsconfig.lint.json']) {
    assert.ok(!existsSync(join(target, left)), left)
  }
})

test('ignores emit-only settings, because no tool emits', (t) => {
  const { noEmit: _, ...emitting } = options
  const { target, run } = stage(t, {
    'src/a.ts': 'export {}\n',
    'tsconfig.lint.json': { compilerOptions: { ...emitting, declaration: true, outDir: 'dist' }, include: ['src'] },
  })
  assert.deepEqual(run().files, ['src/a.ts'])
  assert.equal(JSON.parse(readFileSync(join(target, 'tsconfig.json'), 'utf8')).compilerOptions.noEmit, true)
})

test('drops Biome suppressions only on request and only in the staged copy', (t) => {
  const source = '// biome-ignore lint/old: x\nexport {}\n'
  const files = { 'a.ts': source, 'tsconfig.lint.json': { compilerOptions: options } }
  for (const [drop, text] of [[true, '// biome-former lint/old: x\nexport {}\n'], [false, source]] as const) {
    const { target, run } = stage(t, files, undefined, drop)
    run()
    assert.equal(readFileSync(join(target, 'a.ts'), 'utf8'), text)
    assert.equal(readFileSync(join(dirname(target), 'src-repo', 'a.ts'), 'utf8'), source)
  }
})

test('refuses a staged project that resolves to a different program', (t) => {
  const { target, run } = stage(t, {
    'a.ts': "import './gone'\n", 'tsconfig.lint.json': { compilerOptions: options, files: ['a.ts'] },
  })
  mkdirSync(target)
  writeFileSync(join(target, 'gone.ts'), 'export {}\n')
  assert.throws(run, /staged project differs/)
})

test('refuses to stage broken configs and empty file sets', (t) => {
  const a = { 'a.ts': 'export {}\n' }
  const cases: [Record<string, string | object>, RegExp][] = [
    [{ ...a, 'tsconfig.lint.json': '{ "compilerOptions": ' }, /tsconfig/],
    [{ ...a, 'tsconfig.lint.json': { extends: './missing.json' } }, /missing\.json/],
    [{ ...a, 'tsconfig.lint.json': { extends: './tsconfig.lint.json' } }, /circular/i],
    [{ ...a, 'tsconfig.lint.json': { extends: '@tsconfig/node22' } }, /@tsconfig\/node22/],
    [{ ...a, 'sub/base.json': {}, 'tsconfig.lint.json': { extends: './sub/base.json' } }, /another directory/],
    [{ ...a, 'tsconfig.lint.json': { compilerOptions: { ...options, types: ['vitest/globals'] } } }, /vitest\/globals/],
    [{ ...a, 'tsconfig.lint.json': { compilerOptions: { ...options, moduleResolution: 'node' } } }, /moduleResolution/],
    [{ ...a, 'tsconfig.lint.json': { compilerOptions: { ...options, unknownOption: true } } }, /unknownOption/],
    [{ ...a, 'tsconfig.lint.json': { compilerOptions: options, include: ['none/**/*'] } }, /No inputs/],
    [{ 'a.d.ts': 'export {}\n', 'tsconfig.lint.json': { compilerOptions: options } }, /no lintable files/],
  ]
  for (const [files, message] of cases) assert.throws(stage(t, files).run, message, String(message))
})

test('kysely is linted without exclusions and jose beyond its barrel file', () => {
  const kysely = FIXTURES.find((spec) => spec.name === 'kysely')!
  assert.equal(kysely.lintTsconfig, undefined)
  assert.deepEqual(Object.keys(kysely.extraFiles!), ['pulsec-buffer.d.ts', 'tsconfig.pulsec.json'])
  const jose = FIXTURES.find((spec) => spec.name === 'jose')!
  assert.deepEqual(JSON.parse(jose.extraFiles![jose.lintTsconfig!]).include, ['src/**/*.ts'])
})
