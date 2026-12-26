import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

// The worker pool starts above 8 files. Repeat the parallel run because one
// schedule can match the sequential result by chance.
const moduleCount = 24
const parallelRuns = 8

type Kind = 'clean' | 'broken'

function moduleName(index: number) {
  return `m${String(index).padStart(2, '0')}`
}

/* Every module calls the unannotated export of the previous one, so its types
   depend on a return type inferred from another module's body. */
function moduleSource(index: number, kind: Kind) {
  const lines: string[] = []
  if (index > 0) lines.push(`import { next as previous } from './${moduleName(index - 1)}'`)
  const call = index > 0 ? 'previous(value)' : 'value'
  lines.push(
    `export function next(value: number) { return ${call} + 1 }`,
    'export async function work(): Promise<void> {}',
    '// @ts-ignore',
    `export const suppressed: string = next(${index})`,
  )
  if (kind === 'broken') {
    lines.push(`export const wrong: string = next(${index})`, 'export function start(): void { work() }')
  }
  return lines.join('\n') + '\n'
}

function project(t: import('node:test').TestContext, isBroken: (index: number) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-check-parallel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        noEmit: true,
        lib: ['ES2023'],
        types: [],
      },
      include: ['*.ts'],
    }),
  )
  for (let i = 0; i < moduleCount; i++) {
    writeFileSync(join(dir, `${moduleName(i)}.ts`), moduleSource(i, isBroken(i) ? 'broken' : 'clean'))
  }
  return dir
}

function run(dir: string, args: string[], mode: 'single' | 'parallel' | 'no-isolate') {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of ['PULSEC_SINGLE_THREAD', 'PULSEC_V2_NO_ISOLATE', 'PULSEC_NATIVE_STATS', 'PULSEC_C_V2']) delete env[name]
  if (mode === 'single') env.PULSEC_SINGLE_THREAD = '1'
  if (mode === 'no-isolate') env.PULSEC_V2_NO_ISOLATE = '1'
  const result = spawnSync(bin, [...args, '-p', join(dir, 'tsconfig.json')], { env })
  assert.equal(result.error, undefined)
  assert.equal(result.signal, null, `${args.join(' ')} was killed by ${result.signal}`)
  return { status: result.status, stdout: result.stdout.toString('hex'), stderr: result.stderr.toString('hex') }
}

function text(hex: string) {
  return Buffer.from(hex, 'hex').toString('utf8')
}

const commands: { name: string; args: string[] }[] = [
  { name: 'check --json', args: ['check', '--v2', '--json'] },
  { name: 'check', args: ['check', '--v2'] },
  { name: 'lint --json', args: ['lint', '--v2', '--rule', 'no-floating-promises', '--json'] },
  { name: 'lint', args: ['lint', '--v2', '--rule', 'no-floating-promises'] },
]

for (const { name, args } of commands) {
  test(`${name} is byte-identical with and without PULSEC_SINGLE_THREAD on mixed modules`, { skip }, (t) => {
    const isBroken = (index: number) => index % 3 === 1
    const dir = project(t, isBroken)
    const expected = run(dir, args, 'single')
    const stdout = text(expected.stdout)
    assert.equal(expected.status, 1, `stdout: ${stdout}\nstderr: ${text(expected.stderr)}`)
    // Guard against comparing two empty or declined outputs.
    for (let i = 0; i < moduleCount; i++) {
      assert.equal(stdout.includes(`${moduleName(i)}.ts`), isBroken(i), `${moduleName(i)} in: ${stdout}`)
    }
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, 'parallel'), expected)
  })

  test(`${name} is byte-identical with and without PULSEC_SINGLE_THREAD on clean modules`, { skip }, (t) => {
    const dir = project(t, () => false)
    const expected = run(dir, args, 'single')
    assert.equal(expected.status, 0, `stdout: ${text(expected.stdout)}\nstderr: ${text(expected.stderr)}`)
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, 'parallel'), expected)
  })
}

// Leaf modules are checked in forked batches only above 120,000 syntax nodes, so
// these modules are large enough to cross that threshold.
const leafCount = 32
const functionsPerLeaf = 130

type LeafKind = 'clean' | 'broken' | 'declined'

function leafSource(index: number, kind: LeafKind) {
  const lines = [`import type { Shape } from './base'`, `import { area, work } from './base'`]
  if (kind === 'declined') lines.push(`import { missing } from './missing'`, 'export const lost = missing')
  for (let i = 0; i < functionsPerLeaf; i++) {
    lines.push(
      `export function measure${i}(shape: Shape): number {`,
      `  if (shape.kind === 'circle') return shape.radius + ${index + i}`,
      `  return area(shape) + shape.side * ${i}`,
      '}',
    )
  }
  lines.push(
    'export async function run(): Promise<void> { await work() }',
    '// @ts-ignore',
    `export const suppressed: string = measure0({ kind: 'square', side: ${index} })`,
  )
  if (kind === 'broken') {
    lines.push(
      `export const wrong: string = measure1({ kind: 'circle', radius: ${index} })`,
      'export function start(): void { work() }',
    )
  }
  return lines.join('\n') + '\n'
}

function leafProject(t: import('node:test').TestContext, kindOf: (index: number) => LeafKind) {
  const dir = project(t, () => false)
  for (let i = 0; i < moduleCount; i++) rmSync(join(dir, `${moduleName(i)}.ts`))
  writeFileSync(
    join(dir, 'base.ts'),
    [
      `export interface Circle { kind: 'circle'; radius: number }`,
      `export interface Square { kind: 'square'; side: number }`,
      'export type Shape = Circle | Square',
      `export function area(shape: Shape): number { return shape.kind === 'circle' ? shape.radius : shape.side }`,
      'export async function work(): Promise<void> {}',
      '',
    ].join('\n'),
  )
  for (let i = 0; i < leafCount; i++) writeFileSync(join(dir, `${moduleName(i)}.ts`), leafSource(i, kindOf(i)))
  return dir
}

for (const { name, args } of commands) {
  test(`${name} is byte-identical when ${leafCount} leaf modules run in forked batches`, { skip }, (t) => {
    const isBroken = (index: number) => index % 3 === 1
    const dir = leafProject(t, (index) => (isBroken(index) ? 'broken' : 'clean'))
    const expected = run(dir, args, 'single')
    const stdout = text(expected.stdout)
    assert.equal(expected.status, 1, `stdout: ${stdout}\nstderr: ${text(expected.stderr)}`)
    for (let i = 0; i < leafCount; i++) {
      assert.equal(stdout.includes(`${moduleName(i)}.ts`), isBroken(i), `${moduleName(i)} in: ${stdout}`)
    }
    assert.deepEqual(run(dir, args, 'no-isolate'), expected)
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, 'parallel'), expected)
  })

  test(`${name} reports declined leaf modules identically from forked batches`, { skip }, (t) => {
    const isDeclined = (index: number) => index % 5 === 2
    const dir = leafProject(t, (index) => (isDeclined(index) ? 'declined' : 'clean'))
    const expected = run(dir, args, 'single')
    const stderr = text(expected.stderr)
    assert.equal(expected.status, 2, `stdout: ${text(expected.stdout)}\nstderr: ${stderr}`)
    for (let i = 0; i < leafCount; i++) {
      assert.equal(stderr.includes(`${moduleName(i)}.ts`), isDeclined(i), `${moduleName(i)} in: ${stderr}`)
    }
    assert.deepEqual(run(dir, args, 'no-isolate'), expected)
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, 'parallel'), expected)
  })
}

function forkStats(dir: string) {
  const result = spawnSync(bin, ['check', '--v2', '-p', join(dir, 'tsconfig.json')], {
    env: { ...process.env, PULSEC_V2_TYPE_STATS: '1' },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const stats = /deferred=(\d+) batches=(\d+)/.exec(result.stderr)
  assert.ok(stats, result.stderr)
  return { deferred: Number(stats[1]), batches: Number(stats[2]) }
}

test('the leaf project really uses forked batches', { skip }, (t) => {
  // base.ts is imported, so only its annotated function bodies are deferred.
  assert.deepEqual(forkStats(leafProject(t, () => 'clean')), {
    deferred: leafCount + 1,
    batches: process.platform === 'win32' ? 0 : 8,
  })
})

// index.ts re-exports every other module, so index.ts is the only module that
// nothing imports. The other modules can only be deferred body by body.
const barrelModules = 31

type BarrelKind = 'clean' | 'broken' | 'declined'

function barrelSource(index: number, kind: BarrelKind) {
  const id = moduleName(index)
  const lines = [
    `export interface Sized_${id} { size(): number }`,
    `export interface Circle_${id} { kind: 'circle'; radius: number }`,
    `export interface Square_${id} { kind: 'square'; side: number }`,
    `export type Shape_${id} = Circle_${id} | Square_${id}`,
  ]
  // The next module needs this inferred return type, so it cannot be deferred.
  if (index > 0) lines.unshift(`import { next_${moduleName(index - 1)} as previous } from './${moduleName(index - 1)}'`)
  lines.push(`export function next_${id}(value: number) { return ${index > 0 ? 'previous(value)' : 'value'} + 1 }`)
  // Modules differ in size, so the batches are not balanced by count alone.
  for (let i = 0; i < functionsPerLeaf + index * 3; i++) {
    lines.push(
      `export function measure${i}_${id}(shape: Shape_${id}): number {`,
      `  if (shape.kind === 'circle') return shape.radius + ${index + i}`,
      `  return next_${id}(shape.side) * ${i}`,
      '}',
    )
  }
  lines.push(
    `export class Box_${id} implements Sized_${id} {`,
    '  constructor(readonly side: number) {}',
    '  size(): number { return this.side }',
    '}',
    `export async function work_${id}(): Promise<void> {}`,
    `export const total_${id}: number = measure0_${id}({ kind: 'square', side: ${index} })`,
    '// @ts-ignore',
    `export const suppressed_${id}: string = measure0_${id}({ kind: 'square', side: ${index} })`,
  )
  if (kind === 'broken') {
    lines.push(
      `export function wrong_${id}(): string { return total_${id} }`,
      `export function start_${id}(): void { work_${id}() }`,
    )
  }
  // check declines a debugger statement, here only after the module's exports are known.
  if (kind === 'declined') lines.push(`export function stop_${id}(): void { debugger }`)
  return lines.join('\n') + '\n'
}

function barrelProject(t: import('node:test').TestContext, kindOf: (index: number) => BarrelKind) {
  const dir = project(t, () => false)
  for (let i = 0; i < moduleCount; i++) rmSync(join(dir, `${moduleName(i)}.ts`))
  const names = Array.from({ length: barrelModules }, (_, index) => moduleName(index))
  names.forEach((name, index) => writeFileSync(join(dir, `${name}.ts`), barrelSource(index, kindOf(index))))
  writeFileSync(join(dir, 'index.ts'), names.map((name) => `export * from './${name}'\n`).join(''))
  return dir
}

for (const { name, args } of commands) {
  test(`${name} is byte-identical when a barrel re-exports ${barrelModules} modules`, { skip }, (t) => {
    const isBroken = (index: number) => index % 3 === 1
    const dir = barrelProject(t, (index) => (isBroken(index) ? 'broken' : 'clean'))
    const expected = run(dir, args, 'single')
    const stdout = text(expected.stdout)
    assert.equal(expected.status, 1, `stdout: ${stdout}\nstderr: ${text(expected.stderr)}`)
    for (let i = 0; i < barrelModules; i++) {
      assert.equal(stdout.includes(`${moduleName(i)}.ts`), isBroken(i), `${moduleName(i)} in: ${stdout}`)
    }
    assert.deepEqual(run(dir, args, 'no-isolate'), expected)
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, 'parallel'), expected)
  })
}

test('a body declined in a forked batch is reported identically and still exits with 2', { skip }, (t) => {
  const isDeclined = (index: number) => index % 5 === 2
  const dir = barrelProject(t, (index) => (isDeclined(index) ? 'declined' : 'clean'))
  const args = ['check', '--v2']
  const expected = run(dir, args, 'single')
  const stderr = text(expected.stderr)
  assert.equal(expected.status, 2, `stdout: ${text(expected.stdout)}\nstderr: ${stderr}`)
  // Importers stay checked because the exported types were known before the body failed.
  for (let i = 0; i < barrelModules; i++) {
    assert.equal(stderr.includes(`${moduleName(i)}.ts`), isDeclined(i), `${moduleName(i)} in: ${stderr}`)
  }
  // Without suspension, importers also cascade-decline on stderr, while exit status and stdout still match.
  const noIsolate = run(dir, args, 'no-isolate')
  assert.equal(noIsolate.status, 2)
  assert.equal(noIsolate.stdout, expected.stdout)
  for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, 'parallel'), expected)
})

test('the barrel project defers every module', { skip }, (t) => {
  assert.deepEqual(forkStats(barrelProject(t, () => 'clean')), {
    deferred: barrelModules + 1,
    batches: process.platform === 'win32' ? 0 : 8,
  })
})

test('disjoint dependency groups with internal cycles match single-threaded output', { skip }, (t) => {
  const files: Record<string, string> = {
    'core.ts': 'export interface Core { id: number }\nexport function makeCore(id: number): Core { return { id } }\n',
  }
  const makeGroup = (prefix: string, broken: boolean) => {
    const bodyLines: string[] = []
    for (let i = 0; i < 60; i++) {
      bodyLines.push(`export function ${prefix}_fn${i}(c: Core): number { return c.id + ${i} }`)
    }
    files[`${prefix}_a.ts`] = [
      `import { type Core, makeCore } from './core'`,
      `import { ${prefix}_b_fn } from './${prefix}_b'`,
      ...bodyLines,
      `export const ${prefix}_a_val: number = makeCore(1).id + ${prefix}_b_fn()`,
      broken ? `export const ${prefix}_err: string = ${prefix}_a_val` : '',
    ].join('\n')
    files[`${prefix}_b.ts`] = [
      `import { type Core } from './core'`,
      `import { ${prefix}_fn0 } from './${prefix}_a'`,
      `export function ${prefix}_b_fn(): number { return ${prefix}_fn0({ id: 2 }) }`,
    ].join('\n')
    files[`${prefix}_index.ts`] = `export * from './${prefix}_a'\nexport * from './${prefix}_b'\n`
  }
  for (let g = 0; g < 6; g++) makeGroup(`g${g}`, g === 3)
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-v2-groups-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true, types: [] },
    include: ['*.ts'],
  }))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  const expected = run(dir, ['check', '--v2'], 'single')
  assert.equal(expected.status, 1, text(expected.stdout) + text(expected.stderr))
  assert.match(text(expected.stdout), /TS2322/)
  assert.deepEqual(run(dir, ['check', '--v2'], 'no-isolate'), expected)
  for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, ['check', '--v2'], 'parallel'), expected)
})
