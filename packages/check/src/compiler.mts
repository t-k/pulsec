import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type TsTypes from 'typescript'

const require = createRequire(import.meta.url)

type TsModule = typeof TsTypes

export interface TsError extends Error {
  code: string
  foundVersion?: string
  resolvedPath?: string
}

export interface CompilerInfo {
  ts: TsModule
  version: string
  path: string
}

export interface BomAwareCompilerHost extends TsTypes.CompilerHost {
  hasBom(path: string): boolean
}

interface ResolveCandidate {
  path: string
  pkgOnly: boolean
}

interface InspectedTs {
  ts: TsModule | null
  version: string
  path: string
  valid: boolean
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code
  }
  return undefined
}

function readPackageVersion(resolvedPath: string): string | null {
  let dir = dirname(resolvedPath)
  for (let i = 0; i < 3; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: unknown }
      if (typeof pkg?.version === 'string' && pkg.version) return pkg.version
    } catch {
      // continue walking up
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function isSupportedVersion(version: string | null): boolean {
  if (typeof version !== 'string' || !version) return true
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!m) return true
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (major === 6) return true
  if (major === 5) return minor > 9 || (minor === 9 && patch >= 3)
  return false
}

function hasJsCompilerApi(mod: unknown): mod is TsModule {
  if (!mod || typeof mod !== 'object') return false
  const rec = mod as Record<string, unknown>
  const sys = rec.sys as Record<string, unknown> | undefined
  const scriptTarget = rec.ScriptTarget as Record<string, unknown> | undefined
  return Boolean(
    typeof rec.transpileModule === 'function' &&
      typeof rec.createSourceFile === 'function' &&
      typeof rec.getParsedCommandLineOfConfigFile === 'function' &&
      typeof rec.transpileDeclaration === 'function' &&
      sys &&
      typeof sys.directoryExists === 'function' &&
      scriptTarget &&
      scriptTarget.ESNext !== undefined,
  )
}

function createTsError(
  code: string,
  message: string,
  extra?: Pick<TsError, 'foundVersion' | 'resolvedPath'>,
): TsError {
  const err = new Error(message) as TsError
  err.code = code
  if (extra) Object.assign(err, extra)
  return err
}

function tryResolveCandidate(specifier: string, searchPaths: string[]): ResolveCandidate | null {
  try {
    return { path: require.resolve(specifier, { paths: searchPaths }), pkgOnly: false }
  } catch (err: unknown) {
    const code = getErrorCode(err)
    if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || code === 'ERR_MODULE_NOT_FOUND') {
      try {
        return { path: require.resolve(`${specifier}/package.json`, { paths: searchPaths }), pkgOnly: true }
      } catch {
        return null
      }
    }
    if (code === 'MODULE_NOT_FOUND') return null
    throw err
  }
}

function loadAndInspect(resolvedPath: string, pkgOnly = false): InspectedTs {
  if (pkgOnly) {
    const version = readPackageVersion(resolvedPath) || 'unknown'
    return { ts: null, version, path: resolvedPath, valid: false }
  }
  let mod: unknown = null
  try {
    mod = require(resolvedPath)
  } catch {
    const version = readPackageVersion(resolvedPath) || 'unknown'
    return { ts: null, version, path: resolvedPath, valid: false }
  }
  const modVersion =
    typeof mod === 'object' && mod !== null && 'version' in mod && typeof mod.version === 'string'
      ? mod.version
      : ''
  const version = modVersion || readPackageVersion(resolvedPath) || 'unknown'
  const valid = hasJsCompilerApi(mod) && isSupportedVersion(version === 'unknown' ? null : version)
  return { ts: valid ? (mod as TsModule) : null, version, path: resolvedPath, valid }
}

function unsupportedError(version: string, resolvedPath: string): TsError {
  return createTsError(
    'TYPESCRIPT_UNSUPPORTED_VERSION',
    `TypeScript 5.9.3-6.x is required; found ${version} at ${resolvedPath}. Set PULSEC_TS_PATH, add "typescript-6": "npm:typescript@6.0.3", or install typescript@6.`,
    { foundVersion: version, resolvedPath },
  )
}

function requiredError(detail?: string): TsError {
  return createTsError(
    'TYPESCRIPT_REQUIRED',
    detail ||
      'TypeScript 5.9.3-6.x is required. Install typescript@6, add "typescript-6": "npm:typescript@6.0.3", or set PULSEC_TS_PATH.',
  )
}

const UNTRUSTED_CWD_HINT =
  'TypeScript 5.9.3-6.x is required, and the one of the working directory is not loaded because that directory is not trusted (--no-config). Install typescript@6 next to pulsec, or set PULSEC_TS_PATH to the path of a compiler you trust.'

let cachedKey: string | null = null
let cachedInfo: CompilerInfo | null = null
export let ts: TsModule

/**
 * Loading a compiler runs its code, so a package under the working directory must not be loaded when that directory is
 * not trusted. `PULSEC_TS_UNTRUSTED_CWD=1`, which `pulsec-lint --no-config` sets, limits the search to the installation
 * of this package. A path in `PULSEC_TS_PATH` that is absolute or starts with `.` is the choice of the user and stays.
 */
function isCwdUntrusted(): boolean {
  return process.env.PULSEC_TS_UNTRUSTED_CWD === '1'
}

export function compilerInfo(): CompilerInfo {
  const envPath = process.env.PULSEC_TS_PATH || ''
  const cwd = process.cwd()
  const untrusted = isCwdUntrusted()
  const key = `${envPath}\0${cwd}\0${untrusted}`
  if (cachedKey === key && cachedInfo) {
    ts = cachedInfo.ts
    return cachedInfo
  }
  const searchPaths = untrusted ? [import.meta.dirname] : [cwd, import.meta.dirname]
  let info: CompilerInfo | null = null

  if (envPath) {
    let resolved: string | null = null
    let pkgOnly = false
    const absCandidate = resolve(cwd, envPath)
    if (isAbsolute(envPath) || envPath.startsWith('.') || (!untrusted && existsSync(absCandidate))) {
      try {
        resolved = require.resolve(absCandidate)
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        throw requiredError(`Cannot load TypeScript from PULSEC_TS_PATH="${envPath}": ${msg}`)
      }
    } else {
      const cand = tryResolveCandidate(envPath, searchPaths)
      if (!cand) {
        throw requiredError(`Cannot resolve TypeScript package from PULSEC_TS_PATH="${envPath}"`)
      }
      resolved = cand.path
      pkgOnly = cand.pkgOnly
    }
    const inspected = loadAndInspect(resolved, pkgOnly)
    if (!inspected.valid || !inspected.ts) throw unsupportedError(inspected.version, inspected.path)
    info = { ts: inspected.ts, version: inspected.version, path: inspected.path }
  } else {
    let invalidPrimary: InspectedTs | null = null
    const primaryCand = tryResolveCandidate('typescript', searchPaths)
    if (primaryCand) {
      const inspected = loadAndInspect(primaryCand.path, primaryCand.pkgOnly)
      if (inspected.valid && inspected.ts) {
        info = { ts: inspected.ts, version: inspected.version, path: inspected.path }
      } else {
        invalidPrimary = inspected
      }
    }
    if (!info) {
      const aliasCand = tryResolveCandidate('typescript-6', searchPaths)
      if (aliasCand) {
        const aliasInspected = loadAndInspect(aliasCand.path, aliasCand.pkgOnly)
        if (aliasInspected.valid && aliasInspected.ts) {
          info = { ts: aliasInspected.ts, version: aliasInspected.version, path: aliasInspected.path }
        } else if (!invalidPrimary) {
          invalidPrimary = aliasInspected
        }
      }
    }
    if (!info) {
      if (invalidPrimary) throw unsupportedError(invalidPrimary.version, invalidPrimary.path)
      throw requiredError(untrusted ? UNTRUSTED_CWD_HINT : undefined)
    }
  }

  cachedKey = key
  cachedInfo = info
  ts = info.ts
  return info
}

export function compiler(): TsModule {
  return compilerInfo().ts
}

export function compilerHost(options: TsTypes.CompilerOptions): TsTypes.CompilerHost {
  const host = compiler().createCompilerHost(options, true)
  const read = host.readFile
  // TypeScript normally removes BOMs. Keep them for source offsets in edits.
  host.readFile = (path: string) => {
    if (!/\.[cm]?[jt]sx?$/i.test(path)) return read(path)
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  }
  return host
}

// Check against TypeScript's BOM-free view, while retaining edit offsets for lint.
const prefixed = new WeakSet<TsTypes.SourceFile>()
export function sourceOffset(source: TsTypes.SourceFile): number {
  return Number(prefixed.has(source))
}

export function stripBom(host: TsTypes.CompilerHost): BomAwareCompilerHost {
  const read = host.readFile
  const parse = host.getSourceFile
  const bom = new Set<string>()
  host.readFile = (path: string) => {
    const text = read(path)
    if (text?.charCodeAt(0) !== 0xfeff) return text
    bom.add(path)
    return text.slice(1)
  }
  host.getSourceFile = (
    path: string,
    languageVersionOrOptions: TsTypes.ScriptTarget | TsTypes.CreateSourceFileOptions,
    onError?: (message: string) => void,
    shouldCreateNewSourceFile?: boolean,
  ) => {
    const source = parse(path, languageVersionOrOptions, onError, shouldCreateNewSourceFile)
    if (source && bom.has(path)) prefixed.add(source)
    return source
  }
  const bomHost = host as BomAwareCompilerHost
  bomHost.hasBom = (path: string) => bom.has(path)
  return bomHost
}
