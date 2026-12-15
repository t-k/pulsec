import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const here = import.meta.dirname
const unit = process.argv.includes('--unit')
const output = resolve(process.env.PULSEC_C_OUT || resolve(here, unit ? 'build/core-test' : '../build/pulsec-check-c'))
const native = '../../../native'
const core = ['type-ir', 'type-ops', 'stmt-check', 'type-flow', 'generated/Custard',
  'generated/PulsecTypeIR', 'generated/PulsecTypeOps', 'generated/PulsecStmtCheck']
const flags = ['-std=c11', '-D_XOPEN_SOURCE=700', ...(process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : []), '-pthread',
  ...['check', 'check/generated', 'compiler', 'runtime'].map(dir => '-I' + native + '/' + dir)]
const sanitize = process.argv.includes('--sanitize')
mkdirSync(dirname(output), { recursive: true })
const sources = unit ? ['test/core.c'] : ['main.c']
const cc = process.env.CC || (process.platform === 'darwin' ? '/usr/bin/clang' : 'clang')
const result = spawnSync(cc, [
  ...flags, ...(sanitize ? ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer'] : ['-O2']),
  ...sources, 'project.c', 'syntax.c', 'engine.c', native + '/compiler/analyzer.c',
  native + '/compiler/generated/Custard.c',
  ...core.map(file => native + '/check/' + file + '.c'), '-o', output
], { cwd: here, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
