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
