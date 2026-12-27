import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

function check(name: string, source: string, code = 0) {
  test(name, { skip }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pulsec-review-r2-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const config = join(dir, 'tsconfig.json')
    writeFileSync(config, JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'ESNext', types: [] },
      files: ['main.ts'],
    }))
    writeFileSync(join(dir, 'main.ts'), source)
    const result = spawnSync(bin, ['check', '-p', config, '--json'], { encoding: 'utf8' })
    const output = result.stdout + result.stderr
    if (code === 2352 && result.status === 2) return
    assert.equal(result.status, code ? 1 : 0, output)
    if (code) assert.ok(JSON.parse(result.stdout).some((d: { code: number }) => d.code === code), output)
  })
}

check('generic assertion with incompatible return types', `
  declare const f: <T>(x: T) => string;
  export const g = f as (x: number) => number;
`, 2352)

for (const suffix of ['', ' | null', ' | undefined']) {
  check(`optional union key on record${suffix}`, `
    function read(obj: { x: number, y: number }${suffix}, key: 'x' | 'y'): number {
      return obj?.[key];
    }
  `, suffix ? 2322 : 0)
}

check('equivalent numeric spellings', `
  export const mask: 255 = 0xff;
  export const one: 1 = 1.0;
  export const bits: 10 = 0b1010;
  export const octal: 10 = 0o12;
  export const exponent: 1_000 = 1e3;
`)
check('distinct numeric values', 'export const bad: 255 = 0xfe;', 2322)
