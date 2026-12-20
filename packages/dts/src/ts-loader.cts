'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

type NodeError = Error & {
  code?: string;
  foundVersion?: string;
  resolvedPath?: string;
};

type TsModuleLike = {
  version?: string;
  transpileModule?: unknown;
  createSourceFile?: unknown;
  getParsedCommandLineOfConfigFile?: unknown;
  transpileDeclaration?: unknown;
  sys?: { directoryExists?: unknown };
  ScriptTarget?: { ESNext?: unknown };
  [key: string]: unknown;
};

export interface TryLoadTypeScriptResult {
  ts: TsModuleLike | null;
  version: string | null;
  path: string | null;
  error: NodeError | null;
}

function readPackageVersion(resolvedPath: string): string | null {
  let dir = path.dirname(resolvedPath);
  for (let i = 0; i < 3; i++) {
    try {
      const pkg: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && typeof pkg === 'object') {
        const version = (pkg as { version?: unknown }).version;
        if (typeof version === 'string' && version) return version;
      }
    } catch {
      // continue walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isSupportedVersion(version: string | null): boolean {
  if (typeof version !== 'string' || !version) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return true;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (major === 6) return true;
  if (major === 5) return minor > 9 || (minor === 9 && patch >= 3);
  return false;
}

function hasJsCompilerApi(mod: unknown): mod is TsModuleLike {
  if (!mod || typeof mod !== 'object') return false;
  const m = mod as TsModuleLike;
  return Boolean(
    typeof m.transpileModule === 'function' &&
    typeof m.createSourceFile === 'function' &&
    typeof m.getParsedCommandLineOfConfigFile === 'function' &&
    typeof m.transpileDeclaration === 'function' &&
    m.sys &&
    typeof m.sys.directoryExists === 'function' &&
    m.ScriptTarget &&
    m.ScriptTarget.ESNext !== undefined,
  );
}

function createTsError(code: string, message: string, extra?: Record<string, unknown>): NodeError {
  const err: NodeError = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function tryResolveCandidate(
  specifier: string,
  searchPaths: string[],
): { path: string; pkgOnly: boolean } | null {
  try {
    return { path: require.resolve(specifier, { paths: searchPaths }), pkgOnly: false };
  } catch (err) {
    const code = (err as NodeError | null)?.code;
    if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || code === 'ERR_MODULE_NOT_FOUND') {
      try {
        return { path: require.resolve(`${specifier}/package.json`, { paths: searchPaths }), pkgOnly: true };
      } catch {
        return null;
      }
    }
    if (code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

interface InspectInfo {
  ts: TsModuleLike | null;
  version: string;
  path: string;
  valid: boolean;
}

function loadAndInspect(resolvedPath: string, pkgOnly = false): InspectInfo {
  if (pkgOnly) {
    const version = readPackageVersion(resolvedPath) || 'unknown';
    return { ts: null, version, path: resolvedPath, valid: false };
  }
  let mod: unknown = null;
  try {
    mod = require(resolvedPath);
  } catch {
    const version = readPackageVersion(resolvedPath) || 'unknown';
    return { ts: null, version, path: resolvedPath, valid: false };
  }
  const modVersion = mod && typeof mod === 'object' && typeof (mod as TsModuleLike).version === 'string'
    ? (mod as TsModuleLike).version
    : undefined;
  const version = modVersion || readPackageVersion(resolvedPath) || 'unknown';
  const valid = hasJsCompilerApi(mod) && isSupportedVersion(version === 'unknown' ? null : version);
  return { ts: mod as TsModuleLike, version, path: resolvedPath, valid };
}

function unsupportedError(version: string, resolvedPath: string): NodeError {
  return createTsError(
    'TYPESCRIPT_UNSUPPORTED_VERSION',
    `TypeScript 5.9.3-6.x is required; found ${version} at ${resolvedPath}. Set PULSEC_TS_PATH, add "typescript-6": "npm:typescript@6.0.3", or install typescript@6.`,
    { foundVersion: version, resolvedPath },
  );
}

function requiredError(detail?: string): NodeError {
  return createTsError(
    'TYPESCRIPT_REQUIRED',
    detail || 'TypeScript 5.9.3-6.x is required. Install typescript@6, add "typescript-6": "npm:typescript@6.0.3", or set PULSEC_TS_PATH.',
  );
}

let cachedKey: string | null = null;
let cachedResult: TryLoadTypeScriptResult | null = null;

function tryLoadTypeScript(): TryLoadTypeScriptResult {
  const envPath = process.env.PULSEC_TS_PATH || '';
  const cwd = process.cwd();
  const key = `${envPath}\0${cwd}`;
  if (cachedKey === key && cachedResult) return cachedResult;

  const searchPaths = [cwd, __dirname];
  let result: TryLoadTypeScriptResult | undefined;

  if (envPath) {
    let resolved: string | null = null;
    let pkgOnly = false;
    const absCandidate = path.resolve(cwd, envPath);
    if (path.isAbsolute(envPath) || envPath.startsWith('.') || fs.existsSync(absCandidate)) {
      try {
        resolved = require.resolve(absCandidate);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result = {
          ts: null,
          version: null,
          path: absCandidate,
          error: requiredError(`Cannot load TypeScript from PULSEC_TS_PATH="${envPath}": ${msg}`),
        };
      }
    } else {
      const cand = tryResolveCandidate(envPath, searchPaths);
      if (!cand) {
        result = {
          ts: null,
          version: null,
          path: envPath,
          error: requiredError(`Cannot resolve TypeScript package from PULSEC_TS_PATH="${envPath}"`),
        };
      } else {
        resolved = cand.path;
        pkgOnly = cand.pkgOnly;
      }
    }
    if (!result && resolved) {
      const info = loadAndInspect(resolved, pkgOnly);
      if (info.valid) {
        result = { ts: info.ts, version: info.version, path: info.path, error: null };
      } else {
        result = { ts: null, version: info.version, path: info.path, error: unsupportedError(info.version, info.path) };
      }
    }
  } else {
    let invalidPrimary: InspectInfo | null = null;
    const primaryCand = tryResolveCandidate('typescript', searchPaths);
    if (primaryCand) {
      const info = loadAndInspect(primaryCand.path, primaryCand.pkgOnly);
      if (info.valid) {
        result = { ts: info.ts, version: info.version, path: info.path, error: null };
      } else {
        invalidPrimary = info;
      }
    }
    if (!result) {
      const aliasCand = tryResolveCandidate('typescript-6', searchPaths);
      if (aliasCand) {
        const aliasInfo = loadAndInspect(aliasCand.path, aliasCand.pkgOnly);
        if (aliasInfo.valid) {
          result = { ts: aliasInfo.ts, version: aliasInfo.version, path: aliasInfo.path, error: null };
        } else if (!invalidPrimary) {
          invalidPrimary = aliasInfo;
        }
      }
    }
    if (!result) {
      if (invalidPrimary) {
        result = {
          ts: null,
          version: invalidPrimary.version,
          path: invalidPrimary.path,
          error: unsupportedError(invalidPrimary.version, invalidPrimary.path),
        };
      } else {
        result = { ts: null, version: null, path: null, error: requiredError() };
      }
    }
  }

  cachedKey = key;
  cachedResult = result!;
  return cachedResult;
}

module.exports = { tryLoadTypeScript };
