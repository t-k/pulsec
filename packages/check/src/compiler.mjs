import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)

function readPackageVersion(resolvedPath) {
  let dir = dirname(resolvedPath)
  for (let i = 0; i < 3; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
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

function isSupportedVersion(version) {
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

function hasJsCompilerApi(mod) {
  return Boolean(
    mod &&
      typeof mod === 'object' &&
      typeof mod.transpileModule === 'function' &&
      typeof mod.createSourceFile === 'function' &&
      typeof mod.getParsedCommandLineOfConfigFile === 'function' &&
      typeof mod.transpileDeclaration === 'function' &&
      mod.sys &&
      typeof mod.sys.directoryExists === 'function' &&
      mod.ScriptTarget &&
      mod.ScriptTarget.ESNext !== undefined,
  )
}

function createTsError(code, message, extra) {
  const err = new Error(message)
  err.code = code
  if (extra) Object.assign(err, extra)
  return err
}

function tryResolveCandidate(specifier, searchPaths) {
  try {
    return { path: require.resolve(specifier, { paths: searchPaths }), pkgOnly: false }
  } catch (err) {
    if (err && (err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || err.code === 'ERR_MODULE_NOT_FOUND')) {
      try {
        return { path: require.resolve(`${specifier}/package.json`, { paths: searchPaths }), pkgOnly: true }
      } catch {
        return null
      }
    }
    if (err && err.code === 'MODULE_NOT_FOUND') return null
    throw err
  }
}

function loadAndInspect(resolvedPath, pkgOnly = false) {
  if (pkgOnly) {
    const version = readPackageVersion(resolvedPath) || 'unknown'
    return { ts: null, version, path: resolvedPath, valid: false }
  }
  let mod = null
  try {
    mod = require(resolvedPath)
  } catch {
    const version = readPackageVersion(resolvedPath) || 'unknown'
    return { ts: null, version, path: resolvedPath, valid: false }
  }
  const version = (typeof mod?.version === 'string' && mod.version) || readPackageVersion(resolvedPath) || 'unknown'
  const valid = hasJsCompilerApi(mod) && isSupportedVersion(version === 'unknown' ? null : version)
  return { ts: mod, version, path: resolvedPath, valid }
}

function unsupportedError(version, resolvedPath) {
  return createTsError(
    'TYPESCRIPT_UNSUPPORTED_VERSION',
    `TypeScript 5.9.3-6.x is required; found ${version} at ${resolvedPath}. Set PULSEC_TS_PATH, add "typescript-6": "npm:typescript@6.0.3", or install typescript@6.`,
    { foundVersion: version, resolvedPath },
  )
}

function requiredError(detail) {
  return createTsError(
    'TYPESCRIPT_REQUIRED',
    detail ||
      'TypeScript 5.9.3-6.x is required. Install typescript@6, add "typescript-6": "npm:typescript@6.0.3", or set PULSEC_TS_PATH.',
  )
}

let cachedKey = null
let cachedInfo = null
export let ts

export function compilerInfo() {
  const envPath = process.env.PULSEC_TS_PATH || ''
  const cwd = process.cwd()
  const key = `${envPath}\0${cwd}`
  if (cachedKey === key && cachedInfo) {
    ts = cachedInfo.ts
    return cachedInfo
  }
  const searchPaths = [cwd, import.meta.dirname]
  let info = null

  if (envPath) {
    let resolved = null
    let pkgOnly = false
    const absCandidate = resolve(cwd, envPath)
    if (isAbsolute(envPath) || envPath.startsWith('.') || existsSync(absCandidate)) {
      try {
        resolved = require.resolve(absCandidate)
      } catch (err) {
        throw requiredError(`Cannot load TypeScript from PULSEC_TS_PATH="${envPath}": ${err.message}`)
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
    if (!inspected.valid) throw unsupportedError(inspected.version, inspected.path)
    info = { ts: inspected.ts, version: inspected.version, path: inspected.path }
  } else {
    let invalidPrimary = null
    const primaryCand = tryResolveCandidate('typescript', searchPaths)
    if (primaryCand) {
      const inspected = loadAndInspect(primaryCand.path, primaryCand.pkgOnly)
      if (inspected.valid) {
        info = { ts: inspected.ts, version: inspected.version, path: inspected.path }
      } else {
        invalidPrimary = inspected
      }
    }
    if (!info) {
      const aliasCand = tryResolveCandidate('typescript-6', searchPaths)
      if (aliasCand) {
        const aliasInspected = loadAndInspect(aliasCand.path, aliasCand.pkgOnly)
        if (aliasInspected.valid) {
          info = { ts: aliasInspected.ts, version: aliasInspected.version, path: aliasInspected.path }
        } else if (!invalidPrimary) {
          invalidPrimary = aliasInspected
        }
      }
    }
    if (!info) {
      if (invalidPrimary) throw unsupportedError(invalidPrimary.version, invalidPrimary.path)
      throw requiredError()
    }
  }

  cachedKey = key
  cachedInfo = info
  ts = info.ts
  return info
}

export function compiler() {
  return compilerInfo().ts
}
export function compilerHost(options) {
  const host = compiler().createCompilerHost(options, true)
  const read = host.readFile
  // TypeScript normally removes BOMs. Keep them for source offsets in edits.
  host.readFile = (path) => {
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
const prefixed = new WeakSet()
export function sourceOffset(source) {
  return Number(prefixed.has(source))
}
export function stripBom(host) {
  const read = host.readFile,
    parse = host.getSourceFile
  const bom = new Set()
  host.readFile = (path) => {
    const text = read(path)
    if (text?.charCodeAt(0) !== 0xfeff) return text
    bom.add(path)
    return text.slice(1)
  }
  host.getSourceFile = (path, ...args) => {
    const source = parse(path, ...args)
    if (source && bom.has(path)) prefixed.add(source)
    return source
  }
  host.hasBom = (path) => bom.has(path)
  return host
}
