import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const lld = '/opt/homebrew/opt/lld@22/bin/wasm-ld'
export const linker = process.env.WASM_LD || (existsSync(lld) ? lld : 'wasm-ld')
export const hasLinker = spawnSync(linker, ['--version']).status === 0
