// Where the language server is and how to start it. Nothing here depends on the editor.
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** The command of `@pulsec/lsp`. `pulsec-lsp` is the smaller, lint-only server of `@pulsec/lint`. */
export const COMMAND = 'pulsec-language-server'

/** The script behind the command, relative to the directory it was installed into. */
const SCRIPT = join('node_modules', '@pulsec', 'lsp', 'dist', 'bin', 'pulsec-lsp.mjs')

export interface ServerLocation {
  path: string
  /** Whether `path` is a script for Node.js instead of an executable. */
  script: boolean
}

export interface SearchOptions {
  /** The directories of the workspace folders. */
  folders: readonly string[]
  /** The value of `pulsec.lsp.path`. */
  configured: string
  /** The directories of `PATH`. */
  searchPath: readonly string[]
  platform: string
}

/** The installation in the workspace comes first, then the configured path, then `PATH`. */
export function findServer({ folders, configured, searchPath, platform }: SearchOptions): ServerLocation {
  for (const folder of folders) {
    // The script needs no Node.js on `PATH`, which editors started from a desktop often lack.
    const script = join(folder, SCRIPT)
    if (existsSync(script)) return { path: script, script: true }
    const command = join(folder, 'node_modules', '.bin', COMMAND)
    if (platform !== 'win32' && existsSync(command)) return { path: command, script: false }
  }
  if (configured) {
    if (!isAbsolute(configured)) throw new Error('pulsec.lsp.path must be an absolute path')
    if (/\.(?:cmd|bat|ps1)$/i.test(configured)) {
      throw new Error(`pulsec.lsp.path must name the script itself (${SCRIPT}), not a shell wrapper`)
    }
    return { path: configured, script: /\.[cm]?js$/i.test(configured) }
  }
  if (platform === 'win32') {
    // The command is a batch file there, which cannot be started without a shell. npm puts the
    // packages next to it.
    const script = searchPath.filter(Boolean).map((directory) => join(directory, SCRIPT)).find(existsSync)
    if (script) return { path: script, script: true }
  }
  return { path: COMMAND, script: false }
}

export interface ServerSettings {
  lint: boolean
  preset: string
  /** Absolute paths, or empty. */
  config: string
  tsconfig: string
}

export function serverArguments({ lint, preset, config, tsconfig }: ServerSettings): string[] {
  const args = ['--stdio']
  for (const [name, value] of Object.entries({ config, tsconfig })) {
    if (!value) continue
    if (!isAbsolute(value)) throw new Error(`pulsec.${name} must be an absolute path`)
    args.push(`--${name}`, value)
  }
  if (!lint) args.push('--no-lint')
  // A configuration has its own rules. The default is left out for servers that lack the option.
  else if (!config && preset === 'strict') args.push('--preset', 'strict')
  return args
}
