'use strict';

import type { CssBundleOptions, CssMinifyOptions, CssParseResult } from '../css.js';
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

interface NativeCss {
  parseCss(source: string): string;
  minifyCss(source: string, flags: number): string;
  bundleCss(entry: string, read: (file: string) => string, outdir: string, flags: number): string;
}

let addon: NativeCss | undefined;
function native(): NativeCss {
  if (!addon) {
    const host = require('./compiler-addon.cjs') as { openModuleAddon(): NativeCss };
    const mod = host.openModuleAddon();
    if (typeof mod?.bundleCss !== 'function') throw new Error('Rebuild pulsec with npm run build to enable native CSS support');
    addon = mod;
  }
  return addon;
}

const FLAG = { KEEP_LEGAL: 1, COLORS: 2, ZERO_UNITS: 4 } as const;

function flags(options: CssMinifyOptions): number {
  let bits = 0;
  if (options.colors !== false) bits |= FLAG.COLORS;
  if (options.zeroUnits !== false) bits |= FLAG.ZERO_UNITS;
  if (options.keepLegalComments || options.legalComments === 'inline' || options.legalComments === true) bits |= FLAG.KEEP_LEGAL;
  return bits;
}

function parseCss(source: string, options?: { filename?: string }): CssParseResult {
  const result = JSON.parse(native().parseCss(source)) as CssParseResult;
  if (options?.filename) {
    for (const diagnostic of result.diagnostics) diagnostic.filename = options.filename;
  }
  return result;
}

function minifyCss(source: string, options: CssMinifyOptions | number = {}): string {
  return native().minifyCss(source, typeof options === 'number' ? options : flags(options));
}

function bundleCss(options: CssBundleOptions): { code: string } {
  if (!Array.isArray(options.entries) || !options.entries.length) throw new TypeError('bundleCss requires at least one entry');
  const slash = (name: string) => name.replaceAll('\\', '/');
  const cwd = slash(path.resolve(slash(options.cwd ?? '.')));
  const absolute = (name: string) => slash(path.resolve(cwd, slash(name)));
  const outdir = absolute(options.outdir ?? '.');
  const files = new Map<string, string>();
  for (const [name, source] of Object.entries(options.vfiles ?? {})) {
    files.set(absolute(name), typeof source === 'string' ? source : Buffer.from(source).toString('utf8'));
  }
  function read(file: string): string {
    const source = options.vfiles === undefined ? fs.readFileSync(file, 'utf8') : files.get(absolute(file));
    if (source === undefined) throw new Error('Unresolved CSS import ' + file);
    return source.replace(/^\uFEFF/, '');
  }
  const bits = options.minify ? flags(options) : -1;
  const entries = options.entries.map(absolute);
  if (entries.some(file => file.includes('\n'))) throw new Error('Newline in CSS entry path');
  return { code: native().bundleCss(entries.join('\n'), read, outdir, bits) };
}

module.exports = { parseCss, minifyCss, bundleCss, FLAG };
