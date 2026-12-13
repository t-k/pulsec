import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, copyFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const cwd = import.meta.dirname
const env = { ...process.env, CGO_ENABLED: '1', GOWORK: 'off' }
if (process.platform === 'darwin' && !env.CC && existsSync('/usr/bin/clang')) {
  env.CC = '/usr/bin/clang'
}
function go(args, capture = false) {
  const result = spawnSync('go', args, { cwd, env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`go ${args[0]} failed (${result.status})`)
  return result.stdout?.trim()
}

// Add adapters without editing the module cache. Their private API contract
// must be reviewed on each upstream revision.
const info = JSON.parse(go(['list', '-mod=readonly', '-m', '-json', 'github.com/microsoft/typescript-go'], true))
if (info.Replace || info.Version !== 'v0.0.0-20260820064610-89d5d5b2849a') throw new Error('Unreviewed TypeScript Go revision')
const source = info.Dir ? info : JSON.parse(go(['mod', 'download', '-json', info.Path], true))
if (source.Path !== info.Path || source.Version !== info.Version || source.Sum !== 'h1:RUixEavFxfzraKDEkoR9akAUCBrYipnGZt6VAae2mus=') throw new Error('Unexpected TypeScript Go module')

function copyTree(from, to) {
  mkdirSync(to)
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = resolve(from, entry.name)
    const dst = resolve(to, entry.name)
    if (entry.isDirectory()) copyTree(src, dst)
    else if (entry.isFile()) copyFileSync(src, dst)
    else throw new Error('Unexpected module entry ' + src)
  }
}

const dir = resolve(cwd, '../build')
mkdirSync(dir, { recursive: true })
const scratch = mkdtempSync(resolve(tmpdir(), 'pulsec-go-'))
try {
  const upstream = resolve(scratch, 'typescript-go')
  const modfile = resolve(scratch, 'native.mod')
  mkdirSync(upstream)
  copyFileSync(resolve(cwd, 'go.mod'), modfile)
  copyFileSync(resolve(cwd, 'go.sum'), resolve(scratch, 'native.sum'))
  copyFileSync(resolve(source.Dir, 'go.mod'), resolve(upstream, 'go.mod'))
  copyTree(resolve(source.Dir, 'internal'), resolve(upstream, 'internal'))
  for (const pkg of ['checker', 'compiler']) {
    const target = resolve(upstream, 'internal', pkg)
    copyFileSync(resolve(cwd, 'overlay', pkg + '.go.in'), resolve(target, 'pulsec_plan.go'))
  }
  go(['mod', 'edit', '-modfile', modfile, '-replace=' + info.Path + '=' + upstream])
  const flags = ['-mod=readonly', '-trimpath', '-tags=pulsec_plan', '-modfile', modfile]
  if (process.argv[2] === '--test') go(['test', ...flags, '.'])
  else if (process.argv[2] === '--test-binary') go(['test', ...flags, '-c', '-o', resolve(dir, 'plan.test'), '.'])
  else {
    const output = resolve(dir, process.platform === 'win32' ? 'pulsec-native.exe' : 'pulsec-native')
    go(['build', ...flags, '-ldflags=-s -w', '-o', output, '.'])
    console.log(output)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
