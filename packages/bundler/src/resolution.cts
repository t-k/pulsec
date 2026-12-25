'use strict';

import type * as BundlerTypes from '../index.js';
import type * as AnalyzerTypes from '../../analyzer/index.js';

type PlatformOptions = Pick<Partial<BundlerTypes.BundleOptions>, 'platform' | 'conditions'>;

/** What the `platform` and `conditions` options decide about the entry that a package offers. */
interface PackageResolution {
  platform: BundlerTypes.BundlePlatform;
  /** The conditions that the caller added. */
  conditions: string[];
  /** Every active condition except `default`, for `import` and for `require()`. */
  importConditions: string[];
  requireConditions: string[];
}

const PLATFORM_CONDITIONS: Record<BundlerTypes.BundlePlatform, { import: string[]; require: string[] }> = {
  node: { import: ['import', 'module', 'node'], require: ['require', 'node'] },
  browser: { import: ['import', 'module', 'browser'], require: ['require', 'browser'] },
  neutral: { import: ['import'], require: ['require'] },
};

function packageResolution(options: PlatformOptions): PackageResolution {
  const platform = options.platform ?? 'node';
  if (typeof platform !== 'string' || !Object.hasOwn(PLATFORM_CONDITIONS, platform)) {
    throw new Error(`Unsupported platform: ${String(platform)} (expected node, browser or neutral)`);
  }
  const conditions = options.conditions ?? [];
  // eslint-disable-next-line no-control-regex
  if (!Array.isArray(conditions) || conditions.some((name) => typeof name !== 'string' || name === '' || /[\0-\x20]/.test(name))) {
    throw new Error('`conditions` must be an array of non-empty names without white space');
  }
  const base = PLATFORM_CONDITIONS[platform];
  return {
    platform,
    conditions: [...new Set(conditions)],
    importConditions: [...base.import, ...conditions],
    requireConditions: [...base.require, ...conditions],
  };
}

interface Manifest {
  browser?: unknown;
  main?: string;
  module?: string;
}

interface ManifestReader {
  readPackageJson(file: string): Manifest | null;
}

/** A resolver of the analyzer that picks the same package entries as the native bundler does for these options. */
function createPackageResolver(
  analyzer: typeof AnalyzerTypes,
  options: PlatformOptions,
  resolverOptions: AnalyzerTypes.ResolverOptions
): AnalyzerTypes.FastModuleResolver {
  const { platform, importConditions, requireConditions } = packageResolution(options);
  const withConditions = { ...resolverOptions, conditions: importConditions, requireConditions };
  const resolver = new analyzer.FastModuleResolver(withConditions);
  if (platform === 'browser') {
    const reader = resolver as unknown as ManifestReader;
    const read = reader.readPackageJson;
    reader.readPackageJson = function (file) {
      const manifest = read.call(this, file);
      const entry = manifest?.browser;
      return typeof entry === 'string' && entry !== '' ? { ...manifest, main: entry, module: entry } : manifest;
    };
  }
  return resolver;
}

module.exports = { packageResolution, createPackageResolver };
