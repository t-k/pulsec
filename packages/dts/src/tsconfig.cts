'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

export interface PathTarget {
  baseDir: string;
  hasWildcard: boolean;
  prefix: string;
  suffix: string;
}

export interface PathMatcher {
  pattern: string;
  hasWildcard: boolean;
  prefix: string;
  suffix: string;
  targets: PathTarget[];
}

export interface ResolvedTsconfig {
  configPath: string;
  configDir: string;
  compilerOptions: Record<string, unknown>;
  baseUrl: string | null;
  pathsBaseDir: string;
  pathMatchers: PathMatcher[];
  rootDir: string | null;
  outDir: string | null;
  include: string[] | null;
  exclude: string[] | null;
}

/**
 * Strips single-line comments, block comments, and trailing commas from JSONC
 * without loading the TypeScript compiler.
 */
function stripJsonc(input: string): string {
  let out = '';
  const len = input.length;
  let i = 0;

  while (i < len) {
    const ch = input[i];
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len && input[i] !== '"') {
        if (input[i] === '\\') i += 2;
        else i++;
      }
      if (i < len) i++;
      out += input.slice(start, i);
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('Unterminated block comment in tsconfig');
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }

  // Strip trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  const clen = out.length;
  i = 0;
  while (i < clen) {
    const ch = out[i];
    if (ch === '"') {
      const start = i;
      i++;
      while (i < clen && out[i] !== '"') {
        if (out[i] === '\\') i += 2;
        else i++;
      }
      if (i < clen) i++;
      cleaned += out.slice(start, i);
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < clen && (out[j] === ' ' || out[j] === '\t' || out[j] === '\n' || out[j] === '\r')) {
        j++;
      }
      if (out[j] === '}' || out[j] === ']') {
        i++;
        continue;
      }
    }
    cleaned += ch;
    i++;
  }
  return cleaned;
}

function parseJsonc(text: string, filePath?: string): Record<string, unknown> {
  const cleaned = stripJsonc(text);
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('tsconfig root must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse tsconfig "${filePath}": ${msg}`);
  }
}

function resolveExtendsPath(fromDir: string, spec: string): string {
  const isRelOrAbs = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || path.isAbsolute(spec);
  if (isRelOrAbs) {
    const candidate = path.resolve(fromDir, spec);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    if (!candidate.endsWith('.json')) {
      const withJson = `${candidate}.json`;
      if (fs.existsSync(withJson) && fs.statSync(withJson).isFile()) return withJson;
    }
    const dirConfig = path.join(candidate, 'tsconfig.json');
    if (fs.existsSync(dirConfig) && fs.statSync(dirConfig).isFile()) return dirConfig;
  } else {
    // Support package-based extends (preferring package.json#tsconfig, then tsconfig.json / .json).
    const pkgCandidates = spec.endsWith('.json')
      ? [spec]
      : [`${spec}/package.json`, `${spec}/tsconfig.json`, `${spec}.json`, spec];
    for (let i = 0; i < pkgCandidates.length; i++) {
      try {
        const resolved = require.resolve(pkgCandidates[i], { paths: [fromDir] });
        if (resolved.endsWith('/package.json') || resolved.endsWith('\\package.json')) {
          const pkg: unknown = JSON.parse(fs.readFileSync(resolved, 'utf8'));
          if (pkg && typeof pkg === 'object' && typeof (pkg as { tsconfig?: unknown }).tsconfig === 'string') {
            return path.resolve(path.dirname(resolved), (pkg as { tsconfig: string }).tsconfig);
          }
          const siblingTc = path.join(path.dirname(resolved), 'tsconfig.json');
          if (fs.existsSync(siblingTc) && fs.statSync(siblingTc).isFile()) return siblingTc;
          continue;
        }
        if (resolved.endsWith('.json')) return resolved;
      } catch {
        // try next candidate
      }
    }
  }
  throw new Error(`Cannot resolve tsconfig extends "${spec}" from "${fromDir}"`);
}

function compilePathMatchers(pathsObj: unknown, pathsBaseDir: string): PathMatcher[] {
  if (!pathsObj || typeof pathsObj !== 'object') return [];
  const matchers: PathMatcher[] = [];
  for (const [pattern, targets] of Object.entries(pathsObj as Record<string, unknown>)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIdx = pattern.indexOf('*');
    const prefix = starIdx >= 0 ? pattern.slice(0, starIdx) : pattern;
    const suffix = starIdx >= 0 ? pattern.slice(starIdx + 1) : '';
    const hasWildcard = starIdx >= 0;
    const resolvedTargets: PathTarget[] = targets
      .filter((t): t is string => typeof t === 'string')
      .map(t => {
        const tStar = t.indexOf('*');
        return {
          baseDir: pathsBaseDir,
          hasWildcard: tStar >= 0,
          prefix: tStar >= 0 ? t.slice(0, tStar) : t,
          suffix: tStar >= 0 ? t.slice(tStar + 1) : '',
        };
      });
    if (resolvedTargets.length > 0) {
      matchers.push({ pattern, hasWildcard, prefix, suffix, targets: resolvedTargets });
    }
  }
  // Longer static prefix wins (matches TypeScript's specificity rule).
  matchers.sort((a, b) => {
    if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
    return b.prefix.length - a.prefix.length;
  });
  return matchers;
}

function loadTsconfigInternal(configPath: string, seen: Set<string>): ResolvedTsconfig {
  const absPath = path.resolve(configPath);
  const realPath = fs.realpathSync(absPath);
  if (seen.has(realPath)) {
    throw new Error(`Circular tsconfig extends detected at "${absPath}"`);
  }
  seen.add(realPath);

  const dir = path.dirname(absPath);
  const raw = parseJsonc(fs.readFileSync(absPath, 'utf8'), absPath);

  let mergedOptions: Record<string, unknown> = {};
  let baseUrlDir: string | null = null;
  let pathsOriginDir: string | null = null;
  let rootDir: string | null = null;
  let outDir: string | null = null;
  let include: string[] | null = null;
  let exclude: string[] | null = null;

  if (raw.extends) {
    const extList = Array.isArray(raw.extends) ? raw.extends : [raw.extends];
    for (const extSpec of extList) {
      if (typeof extSpec !== 'string') continue;
      const extPath = resolveExtendsPath(dir, extSpec);
      const base = loadTsconfigInternal(extPath, seen);
      mergedOptions = { ...mergedOptions, ...base.compilerOptions };
      if (base.baseUrl) baseUrlDir = base.baseUrl;
      if (base.compilerOptions.paths) pathsOriginDir = base.pathsBaseDir;
      if (base.rootDir) rootDir = base.rootDir;
      if (base.outDir) outDir = base.outDir;
      if (base.include) include = base.include;
      if (base.exclude) exclude = base.exclude;
    }
  }

  const co = raw.compilerOptions && typeof raw.compilerOptions === 'object'
    ? (raw.compilerOptions as Record<string, unknown>)
    : {};
  mergedOptions = { ...mergedOptions, ...co };

  if (typeof co.baseUrl === 'string') {
    baseUrlDir = path.resolve(dir, co.baseUrl);
  }
  if (co.paths && typeof co.paths === 'object') {
    pathsOriginDir = dir;
  }
  if (typeof co.rootDir === 'string') {
    rootDir = path.resolve(dir, co.rootDir);
  }
  if (typeof co.outDir === 'string') {
    outDir = path.resolve(dir, co.outDir);
  }
  if (Array.isArray(raw.include)) include = (raw.include as string[]).slice();
  if (Array.isArray(raw.exclude)) exclude = (raw.exclude as string[]).slice();

  seen.delete(realPath);
  const pathsBaseDir = baseUrlDir || pathsOriginDir || dir;

  return {
    configPath: absPath,
    configDir: dir,
    compilerOptions: mergedOptions,
    baseUrl: baseUrlDir,
    pathsBaseDir,
    pathMatchers: compilePathMatchers(mergedOptions.paths, pathsBaseDir),
    rootDir,
    outDir,
    include,
    exclude,
  };
}

/**
 * Loads and resolves a tsconfig.json (including JSONC comments and `extends`).
 */
function loadTsconfig(configPath: string): ResolvedTsconfig {
  if (typeof configPath !== 'string' || !configPath) {
    throw new TypeError('loadTsconfig requires a non-empty file path');
  }
  return loadTsconfigInternal(configPath, new Set());
}

module.exports = {
  stripJsonc,
  parseJsonc,
  loadTsconfig,
};
