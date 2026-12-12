import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [native, deno, project, count = '7'] = process.argv.slice(2)
const rounds = Number(count)
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds % 2 === 1)
const version = spawnSync(deno, ['--version'], { encoding: 'utf8' })
assert.equal(version.status, 0)

function compare(input, mode, root) {
  const cwd = join(root, 'src')
  let files
  if (input !== 'project') {
    files = Array.from({ length: 32 }, (_, i) => 'case-' + i + '.ts')
    const valid = 'type Box<T> = {value: T}; export const b: Box<number> = {value: 1};'
    const issue = mode === 'lint' ? 'debugger;' : 'export const x: number = true;'
    for (const file of files) writeFileSync(join(root, file), input === 'valid' ? valid : issue)
  } else {
    cpSync(join(resolve(project), 'src'), cwd, { recursive: true })
    files = readdirSync(cwd, { recursive: true }).filter(name => name.endsWith('.ts')).sort().map(f => 'src/' + f)
  }
  assert(files.length)
  const compilerOptions = { strict: true, module: 'esnext', moduleResolution: 'bundler', skipLibCheck: true, types: [], target: 'es2022' }
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions, files }))
  const args = mode === 'lint'
    ? ['lint', '--no-config', '--rules-tags=', '--rules-include=no-debugger', '--json', ...files]
    : ['check', '--no-lock', '--no-config', '--cached-only', '--unstable-sloppy-imports', ...files]
  const commands = {
    native: [resolve(native), mode, '--json', ...(mode === 'lint' ? ['--rule', 'no-debugger'] : [])],
    deno: [resolve(deno), ...args],
  }
  const expected = input === 'issues' ? files.map(f => [f, 1, mode === 'lint' ? 1 : 14, mode === 'lint' ? 'no-debugger' : 2322]) : []
  // Deno lists only files with findings in its JSON reporter. Verify the
  // complete file count independently using the human reporter.
  if (mode === 'lint') {
    const result = spawnSync(resolve(deno), args.filter(a => a !== '--json'), { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
    assert.equal(result.status, expected.length ? 1 : 0)
    assert.match(result.stderr + result.stdout, new RegExp('Checked ' + files.length + ' files'))
  }
  const samples = { native: [], deno: [] }
  for (let i = 0; i < rounds; i++) {
    for (const tool of i % 2 ? ['deno', 'native'] : ['native', 'deno']) {
      const [cmd, ...argv] = commands[tool]
      const env = { ...process.env, NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1', DENO_DIR: join(root, 'cache-' + i) }
      const start = performance.now()
      const r = spawnSync(cmd, argv, { cwd: root, env, encoding: 'utf8' })
      samples[tool].push(performance.now() - start)
      assert.equal(r.status, expected.length ? 1 : 0, r.stderr)
      let keys
      if (tool === 'native') {
        keys = JSON.parse(r.stdout).map(d => [relative(root, d.fileName), d.line, d.column, d.code ?? d.ruleId])
      } else if (mode === 'lint') {
        const out = JSON.parse(r.stdout)
        assert.deepEqual(out.errors, [])
        assert(out.checked_files.every(f => files.includes(relative(root, f))))
        keys = out.diagnostics.map(d => [relative(root, fileURLToPath(d.filename)), d.range.start.line, d.range.start.col + 1, d.code])
      } else {
        const errors = [...r.stderr.matchAll(/TS(\d+) \[ERROR\]/g)]
        keys = [...r.stderr.matchAll(/at (file:\/\/[^\n]+):(\d+):(\d+)/g)].map((m, j) =>
          [relative(root, fileURLToPath(m[1])), Number(m[2]), Number(m[3]), Number(errors[j][1])])
        assert.equal(keys.length, errors.length)
      }
      assert.deepEqual(keys.sort(), expected.sort())
    }
  }
  const median = Object.fromEntries(Object.entries(samples).map(([k, a]) => [k, a.toSorted((a,b) => a-b)[rounds >> 1]]))
  console.log(JSON.stringify({ version: version.stdout.trim(), input, mode, files: files.length, diagnostics: expected.length, median, samples }))
}

for (const input of ['valid', 'issues', 'project']) {
  for (const mode of ['check', 'lint']) {
    const dir = mkdtempSync(join(tmpdir(), 'pulsec-deno-'))
    try { compare(input, mode, dir) } finally { rmSync(dir, { recursive: true }) }
  }
}
