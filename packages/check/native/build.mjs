import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const dir = resolve(import.meta.dirname, '../build')
mkdirSync(dir, { recursive: true })
const output = resolve(dir, process.platform === 'win32' ? 'pulsec-native.exe' : 'pulsec-native')
const build = spawnSync('go', ['build', '-trimpath', '-mod=readonly', '-ldflags=-s -w', '-o', output, '.'], {
  cwd: import.meta.dirname,
  env: { ...process.env, CGO_ENABLED: '0', GOWORK: 'off' },
  stdio: 'inherit',
})
if (build.error) throw build.error
if (build.status !== 0) process.exit(build.status ?? 1)
console.log(output)
