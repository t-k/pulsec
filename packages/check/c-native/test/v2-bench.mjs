import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const [binary, tsgo, fixtures] = process.argv.slice(2)
if (!fixtures || process.platform !== 'darwin')
  throw new Error('Usage on macOS: node test/v2-bench.mjs <C executable> <standalone tsgo> <fixture root>')

const env = { ...process.env, PULSEC_C_V2: '0', PULSEC_NATIVE_STATS: '0' }
function invoke(command, rss) {
  const [exe, ...args] = rss ? ['/usr/bin/time', '-l', ...command] : command
  const start = performance.now()
  const result = spawnSync(exe, args, { env, encoding: 'utf8' })
  const elapsed = performance.now() - start
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.stdout, command[0] === binary ? '[]\n' : '')
  if (!rss) return elapsed
  const match = result.stderr.match(/(\d+)\s+maximum resident set size/)
  assert.ok(match, result.stderr)
  return Number(match[1])
}

for (const project of ['defu', 'ms', 'cookie']) {
  const config = realpathSync(join(fixtures, project, 'tsconfig.pulsec.json'))
  const engines = [
    { name: 'v2', command: [binary, 'check', '--v2', '--json', '-p', config] },
    { name: 'tsgo', command: [tsgo, '--noEmit', '--pretty', 'false', '-p', config] }
  ]
  for (const engine of engines) {
    invoke(engine.command, false)
    engine.times = []
    engine.peakBytes = 0
  }
  // Collect RSS separately so launching time(1) does not affect latency.
  for (const rss of [false, true]) {
    for (let round = 0; round < 7; round++) {
      for (let j = 0; j < engines.length; j++) {
        const engine = engines[(round + j) % engines.length]
        const sample = invoke(engine.command, rss)
        if (rss) engine.peakBytes = Math.max(engine.peakBytes, sample)
        else engine.times.push(sample)
      }
    }
  }
  const result = { project }
  for (const { name, times, peakBytes } of engines)
    result[name] = { medianMs: +times.sort((a, b) => a - b)[3].toFixed(3), peakBytes }
  result.speedup = +(result.tsgo.medianMs / result.v2.medianMs).toFixed(2)
  console.log(JSON.stringify(result))
}
