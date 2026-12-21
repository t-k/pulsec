import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const headers = process.env.NODE_INCLUDE_DIR || resolve(dirname(process.execPath), '../include/node')
const flags = process.platform === 'darwin' ? ['-bundle', '-undefined', 'dynamic_lookup'] : ['-shared']

mkdirSync(resolve(root, 'build'), { recursive: true })
execFileSync(process.env.CC || 'cc', [
  '-O3', '-std=c11', '-Wall', '-Wextra', '-fPIC', ...flags, '-I' + headers,
  'native/matcher.c', '-o', 'build/matcher.node',
], { cwd: root, stdio: 'inherit' })
