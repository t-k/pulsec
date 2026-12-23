import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const cli = join(import.meta.dirname, '../dist/bin/pulsec-node.mjs')
const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }

test('--version prints the package version and exits with 0', () => {
  for (const flag of ['--version', '-V']) {
    // 設定ファイルもTypeScriptもないディレクトリで動くこと。
    const result = spawnSync(process.execPath, [cli, flag], {
      cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, PULSEC_TS_PATH: './no-such-typescript' },
    })
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, `@pulsec/node ${version}\n`, ''], flag)
  }
})

test('--version after the entry belongs to the script', () => {
  const entry = join(import.meta.dirname, '../dist/bin/pulsec-node.mjs')
  const result = spawnSync(process.execPath, [cli, entry, '--help'], { encoding: 'utf8' })
  assert.match(result.stdout, /pulsec-node --version/)
  assert.equal(spawnSync(process.execPath, [cli, '--', entry, '--version'], { encoding: 'utf8' }).stdout, `@pulsec/node ${version}\n`)
})
