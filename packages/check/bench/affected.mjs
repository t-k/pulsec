// Run in a directory with prepared project checkouts and the native binaries.
// Edits are made only in a temporary copy of each checkout.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const projects = [
  ['hono', 'tsconfig.build.json', 'middleware/powered-by/index.ts', "serverName ?? 'Hono'", "serverName ?? 'Example'"],
  ['ts-pattern', 'tsconfig.json', 'errors.ts', '<unserializable>', '<unknown>'],
  ['jose', 'tsconfig.json', 'jwks/remote.ts', 'Expected 200 OK', 'Expected HTTP 200 OK'],
]
const work = mkdtempSync(join(tmpdir(), 'pulsec-affected-'))
try {
  for (const [project, config, file, from, to] of projects) {
    const cwd = join(work, project)
    cpSync(project, cwd, { recursive: true, filter: path => !path.endsWith('/.git') })
    const path = join(cwd, 'src', file)
    const original = readFileSync(path, 'utf8')
    assert.ok(original.includes(from))
    const edited = original.replace(from, to)
    for (const mode of ['check', 'lint']) {
      function run(binary, reference) {
        const args = [mode, '--json', '-p', config]
        if (reference) args.push('--reference')
        else args.push('--cache-dir', join(work, project + '-' + mode + '-' + binary))
        const start = performance.now()
        const { stdout, stderr, status } = spawnSync(resolve(binary), args, {
          cwd, encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
        })
        const ms = Math.round(performance.now() - start)
        assert.ok(status === 0 || status === 1, stderr)
        return { status, reports: JSON.parse(stdout), stats: JSON.parse(stderr), ms }
      }
      for (const [step, source] of [
        ['cold', original],
        ['body', edited],
        ['error', edited + "\nexport const pulsecInvalid: number = 'bad';\nPromise.resolve();\n"],
        ['fixed', edited],
      ]) {
        writeFileSync(path, source)
        const ref = run('pulsec-native', true)
        if (mode === 'check') assert.equal(ref.status, Number(step === 'error'), JSON.stringify(ref.reports).slice(0, 500))
        for (const binary of ['baseline', 'pulsec-native']) {
          if (!existsSync(binary)) continue
          const result = run(binary, false)
          assert.equal(result.status, ref.status)
          assert.deepEqual(result.reports, ref.reports)
          console.log(project, mode, step, binary, result.reports.length, JSON.stringify(result.stats), result.ms)
        }
      }
      writeFileSync(path, original)
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
