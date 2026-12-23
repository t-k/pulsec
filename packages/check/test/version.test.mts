import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const cli = join(import.meta.dirname, '../dist/bin/pulsec-check.mjs')
const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }

test('--version prints the package version and exits with 0', () => {
  for (const flag of ['--version', '-V']) {
    // 設定ファイルもTypeScriptもないディレクトリで動くこと。
    const result = spawnSync(process.execPath, [cli, flag], {
      cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, PULSEC_TS_PATH: './no-such-typescript' },
    })
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, `@pulsec/check ${version}\n`, ''], flag)
  }
})
