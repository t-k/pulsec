import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, basename } from 'node:path'

const [base, current, count, ...inputs] = process.argv.slice(2)
const rounds = Number(count)
assert(inputs.length && Number.isSafeInteger(rounds) && rounds > 0 && rounds % 2 === 1)
const tools = { base: resolve(base), current: resolve(current), reference: resolve(current) }
for (const input of inputs) {
  const project = input.endsWith('.json')
  const cwd = project ? dirname(resolve(input)) : mkdtempSync(join(tmpdir(), 'pulsec-modules-'))
  try {
    let files
    if (!project) {
      files = readdirSync(input, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && /\.tsx?$/.test(entry.name))
        .map(entry => relative(input, join(entry.parentPath, entry.name))).sort()
      assert(files.length)
      for (const name of files) {
        mkdirSync(dirname(join(cwd, name)), { recursive: true })
        writeFileSync(join(cwd, name), readFileSync(join(input, name)))
      }
      const compilerOptions = {
        strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', jsx: 'preserve',
        noEmit: true, allowImportingTsExtensions: true, types: [], skipLibCheck: true,
      }
      writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions, files }))
    }
    for (const mode of ['check', 'lint']) {
      function run(tool, stats) {
        const args = [mode, '--json']
        if (project) args.push('-p', basename(input))
        if (tool === 'reference') args.push('--reference')
        const env = { ...process.env, PULSEC_NATIVE_STATS: stats ? '1' : '0', PULSEC_NATIVE_TRACE: '0' }
        const start = performance.now()
        const child = spawnSync(tools[tool], args, { cwd, env, encoding: 'utf8', maxBuffer: 128 << 20 })
        const ms = performance.now() - start
        assert(!child.error && !child.signal && [0, 1].includes(child.status), child.error || child.stderr)
        if (!stats) assert.equal(child.stderr, '')
        const diagnostics = JSON.parse(child.stdout)
        assert.equal(child.status, diagnostics.length ? 1 : 0)
        return { diagnostics, ms, stats: stats && JSON.parse(child.stderr) }
      }
      const ref = run('reference', true)
      const opt = run('current', true)
      assert.deepEqual(opt.diagnostics, ref.diagnostics)
      const samples = { base: [], current: [] }
      for (let i = 0; i < rounds; i++) {
        for (const tool of i % 2 ? ['current', 'base'] : ['base', 'current']) {
          const result = run(tool, false)
          assert.deepEqual(result.diagnostics, ref.diagnostics)
          samples[tool].push(result.ms)
        }
      }
      const median = Object.fromEntries(Object.entries(samples).map(([key, xs]) =>
        [key, xs.toSorted((a, b) => a - b)[Math.floor(rounds / 2)]]))
      console.log(JSON.stringify({ input, mode, files: files?.length, diagnostics: ref.diagnostics.length,
        reference: ref.stats, current: opt.stats, median, samples }))
    }
  } finally {
    if (!project) rmSync(cwd, { recursive: true })
  }
}
