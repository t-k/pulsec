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

function run(dir: string, args: string[], singleThread: boolean) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of ['PULSEC_SINGLE_THREAD', 'PULSEC_NATIVE_STATS', 'PULSEC_C_V2']) delete env[name]
  if (singleThread) env.PULSEC_SINGLE_THREAD = '1'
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
    const expected = run(dir, args, true)
    const stdout = text(expected.stdout)
    assert.equal(expected.status, 1, `stdout: ${stdout}\nstderr: ${text(expected.stderr)}`)
    // Guard against comparing two empty or declined outputs.
    for (let i = 0; i < moduleCount; i++) {
      assert.equal(stdout.includes(`${moduleName(i)}.ts`), isBroken(i), `${moduleName(i)} in: ${stdout}`)
    }
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, false), expected)
  })

  test(`${name} is byte-identical with and without PULSEC_SINGLE_THREAD on clean modules`, { skip }, (t) => {
    const dir = project(t, () => false)
    const expected = run(dir, args, true)
    assert.equal(expected.status, 0, `stdout: ${text(expected.stdout)}\nstderr: ${text(expected.stderr)}`)
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, false), expected)
  })
}

// Leaf modules are checked in forked batches only above 20,000 syntax nodes, so
// these modules are large enough to cross that threshold.
const leafCount = 32
const functionsPerLeaf = 60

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
    const expected = run(dir, args, true)
    const stdout = text(expected.stdout)
    assert.equal(expected.status, 1, `stdout: ${stdout}\nstderr: ${text(expected.stderr)}`)
    for (let i = 0; i < leafCount; i++) {
      assert.equal(stdout.includes(`${moduleName(i)}.ts`), isBroken(i), `${moduleName(i)} in: ${stdout}`)
    }
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, false), expected)
  })

  test(`${name} reports declined leaf modules identically from forked batches`, { skip }, (t) => {
    const isDeclined = (index: number) => index % 5 === 2
    const dir = leafProject(t, (index) => (isDeclined(index) ? 'declined' : 'clean'))
    const expected = run(dir, args, true)
    const stderr = text(expected.stderr)
    assert.equal(expected.status, 2, `stdout: ${text(expected.stdout)}\nstderr: ${stderr}`)
    for (let i = 0; i < leafCount; i++) {
      assert.equal(stderr.includes(`${moduleName(i)}.ts`), isDeclined(i), `${moduleName(i)} in: ${stderr}`)
    }
    for (let i = 0; i < parallelRuns; i++) assert.deepEqual(run(dir, args, false), expected)
  })
}

test('the leaf project really uses forked batches', { skip }, (t) => {
  const dir = leafProject(t, () => 'clean')
  const result = spawnSync(bin, ['check', '--v2', '-p', join(dir, 'tsconfig.json')], {
    env: { ...process.env, PULSEC_V2_TYPE_STATS: '1' },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const stats = /deferred=(\d+) batches=(\d+)/.exec(result.stderr)
  assert.ok(stats, result.stderr)
  assert.equal(Number(stats[1]), leafCount)
  assert.ok(Number(stats[2]) > 1 && Number(stats[2]) <= 12, result.stderr)
})
