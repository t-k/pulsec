'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readPackageVersion(resolvedPath) {
  let dir = path.dirname(resolvedPath);
  for (let i = 0; i < 3; i++) {
    const pkgPath = path.join(dir, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg?.version === 'string' && pkg.version) return pkg.version;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isSupportedVersion(version) {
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
    mod.ScriptTarget.ESNext !== undefined
  );
}

function createTsError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function tryRequireSpecifier(specifier, searchPaths) {
  const cwd = searchPaths[0];
  // If running from an external consumer project that has its own node_modules/<specifier>,
  // inspect that installation first so a workspace TS 6 does not mask a project's TS 7.
  if (cwd && path.resolve(cwd, 'src') !== __dirname && fs.existsSync(path.join(cwd, 'node_modules', specifier))) {
    const cand = tryResolveCandidate(specifier, [cwd]);
    if (cand) return loadAndInspect(cand.path, cand.pkgOnly);
  }
  // Call require(specifier) directly so Node.js module hooks (e.g. registerHooks)
  // see the bare specifier instead of a pre-resolved absolute file path.
  try {
    const mod = require(specifier);
    let resolvedPath = specifier;
    try {
      resolvedPath = require.resolve(specifier);
    } catch {
      // ignore if hook-provided module cannot be resolved via require.resolve
    }
    const version = (typeof mod?.version === 'string' && mod.version) || readPackageVersion(resolvedPath) || 'unknown';
    const valid = hasJsCompilerApi(mod) && isSupportedVersion(version === 'unknown' ? null : version);
    return { ts: mod, version, path: resolvedPath, valid };
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    if (err && (err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || err.code === 'ERR_MODULE_NOT_FOUND')) {
      const cand = tryResolveCandidate(specifier, searchPaths);
      if (cand) return loadAndInspect(cand.path, cand.pkgOnly);
      return null;
    }
    throw err;
  }
}

function tryResolveCandidate(specifier, searchPaths) {
  try {
    return { path: require.resolve(specifier, { paths: searchPaths }), pkgOnly: false };
  } catch (err) {
    if (err && (err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || err.code === 'ERR_MODULE_NOT_FOUND')) {
      try {
        const pkgPath = require.resolve(`${specifier}/package.json`, { paths: searchPaths });
        return { path: pkgPath, pkgOnly: true };
      } catch {
        return null;
      }
    }
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function loadAndInspect(resolvedPath, pkgOnly = false) {
  if (pkgOnly) {
    const version = readPackageVersion(resolvedPath) || 'unknown';
    return { ts: null, version, path: resolvedPath, valid: false };
  }
  let mod = null;
  try {
    mod = require(resolvedPath);
  } catch {
    const version = readPackageVersion(resolvedPath) || 'unknown';
    return { ts: null, version, path: resolvedPath, valid: false };
  }
  const version = (typeof mod?.version === 'string' && mod.version) || readPackageVersion(resolvedPath) || 'unknown';
  const valid = hasJsCompilerApi(mod) && isSupportedVersion(version === 'unknown' ? null : version);
  return { ts: mod, version, path: resolvedPath, valid };
}

function unsupportedError(version, resolvedPath) {
  return createTsError(
    'TYPESCRIPT_UNSUPPORTED_VERSION',
    `TypeScript 5.9.3-6.x is required; found ${version} at ${resolvedPath}. Set PULSEC_TS_PATH, add "typescript-6": "npm:typescript@6.0.3", or install typescript@6.`,
    { foundVersion: version, resolvedPath },
  );
}

function requiredError(detail) {
  return createTsError(
    'TYPESCRIPT_REQUIRED',
    detail || 'TypeScript 5.9.3-6.x is required. Install typescript@6, add "typescript-6": "npm:typescript@6.0.3", or set PULSEC_TS_PATH.',
  );
}

let cachedKey = null;
let cachedResult = null;

function resolveTypeScript() {
  const envPath = process.env.PULSEC_TS_PATH || '';
  const cwd = process.cwd();
  const key = `${envPath}\0${cwd}`;
  if (cachedKey === key && cachedResult) return cachedResult;

  const searchPaths = [cwd, __dirname];
  let result;

  if (envPath) {
    let resolved = null;
    let pkgOnly = false;
    const absCandidate = path.resolve(cwd, envPath);
    if (path.isAbsolute(envPath) || envPath.startsWith('.') || fs.existsSync(absCandidate)) {
      try {
        resolved = require.resolve(absCandidate);
      } catch (err) {
        result = {
          ts: null,
          version: null,
          path: absCandidate,
          error: requiredError(`Cannot load TypeScript from PULSEC_TS_PATH="${envPath}": ${err.message}`),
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
    let invalidPrimary = null;
    const primaryInfo = tryRequireSpecifier('typescript', searchPaths);
    if (primaryInfo) {
      if (primaryInfo.valid) {
        result = { ts: primaryInfo.ts, version: primaryInfo.version, path: primaryInfo.path, error: null };
      } else {
        invalidPrimary = primaryInfo;
      }
    }

    if (!result) {
      const aliasInfo = tryRequireSpecifier('typescript-6', searchPaths);
      if (aliasInfo) {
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
  cachedResult = result;
  return result;
}

function loadTypeScript() {
  const res = resolveTypeScript();
  if (res.error) throw res.error;
  return res;
}

function tryLoadTypeScript() {
  return resolveTypeScript();
}

function getTypeScriptVersion() {
  try {
    const res = resolveTypeScript();
    return res.version || null;
  } catch {
    return null;
  }
}

module.exports = {
  loadTypeScript,
  tryLoadTypeScript,
  getTypeScriptVersion,
  isSupportedVersion,
  hasJsCompilerApi,
};
